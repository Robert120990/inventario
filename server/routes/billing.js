import pool from '../db.js';
import { randomUUID } from 'node:crypto';
import { hasModulePermission, requireAdmin } from '../middleware/auth.js';
import {
    DEFAULT_CONTRACT_RATES,
    extractClientIp,
    formatSqlDateOnly,
    logSystemEvent,
    safeJsonParse,
    sendApiError
} from '../utils/helpers.js';

const getSipeBillingService = async () => {
    return import('../services/sipeBillingService.js');
};

const ALLOWED_DETAIL_MODES = new Set(['consolidated', 'unitary']);
const ALLOWED_SERVICES_MODES = new Set(['grouped', 'itemized', 'single']);
const ALLOWED_EMISSION_MODES = new Set(['sipe_api', 'live_mh', 'emit', 'sipe_draft', 'staging']);

const sanitizeBillingOptions = (rawOptions, user) => {
    const src = (rawOptions && typeof rawOptions === 'object') ? rawOptions : {};
    const clean = {};

    if (src.condicionOperacion !== undefined) {
        const cond = Number(src.condicionOperacion);
        if (cond === 1 || cond === 2) clean.condicionOperacion = cond;
    }
    if (src.diasCredito !== undefined) {
        const dias = Number.parseInt(src.diasCredito, 10);
        if (Number.isFinite(dias) && dias >= 0 && dias <= 365) clean.diasCredito = dias;
    }
    if (typeof src.detailMode === 'string' && ALLOWED_DETAIL_MODES.has(src.detailMode)) {
        clean.detailMode = src.detailMode;
    }
    if (typeof src.servicesMode === 'string' && ALLOWED_SERVICES_MODES.has(src.servicesMode)) {
        clean.servicesMode = src.servicesMode;
    }
    if (typeof src.emissionMode === 'string' && ALLOWED_EMISSION_MODES.has(src.emissionMode)) {
        clean.emissionMode = src.emissionMode;
    }
    if (typeof src.observaciones === 'string') {
        clean.observaciones = src.observaciones.trim().slice(0, 500);
    }
    if (user?.role === 'admin') {
        if (src.forceReemit === true) clean.forceReemit = true;
        if (src.ignoreDrift === true) clean.ignoreDrift = true;
    }

    return clean;
};

const getInternalIvaRate = async () => {
    try {
        const [rows] = await pool.query(
            "SELECT config_value FROM system_config WHERE config_key = 'contract_rates' LIMIT 1"
        );
        if (rows.length > 0 && rows[0].config_value) {
            const parsed = safeJsonParse(rows[0].config_value, {});
            const rate = Number(parsed?.ivaRate);
            if (Number.isFinite(rate) && rate >= 0 && rate <= 1) {
                return rate;
            }
        }
    } catch {
        // Fallback a tasa por defecto del contrato
    }
    return Number(DEFAULT_CONTRACT_RATES.ivaRate ?? 0.13);
};

const loadCutForBilling = async (cutType, cutId) => {
    const normalizedType = String(cutType || 'daily').toLowerCase().includes('ins') ? 'insurance' : 'daily';
    if (normalizedType === 'insurance') {
        const [rows] = await pool.query('SELECT * FROM insurance_cuts WHERE id = ?', [cutId]);
        if (rows.length === 0) return null;
        const cut = rows[0];
        const cleanStart = formatSqlDateOnly(cut.startDate);
        const cleanCutoff = formatSqlDateOnly(cut.cutoffDate) || '';
        const rowsData = safeJsonParse(cut.rowsData, []) || [];
        const totalsData = safeJsonParse(cut.totalsData, {}) || {};
        return {
            ...cut,
            cutType: 'insurance',
            startDate: cleanStart,
            cutoffDate: cleanCutoff,
            premiumRate: (cut.premiumRate !== null && cut.premiumRate !== undefined && cut.premiumRate !== '')
                ? Number(cut.premiumRate)
                : 0.10,
            isLocked: Boolean(cut.isLocked),
            rowsData,
            totalsData,
            totals: totalsData,
            sipeSaleId: cut.sipe_sale_id ?? null,
            dteCodigoGeneracion: cut.dte_codigo_generacion ?? null,
            dteNumeroControl: cut.dte_numero_control ?? null,
            dteSelloRecepcion: cut.dte_sello_recepcion ?? null,
            dteStatus: cut.dte_status || 'UNBILLED',
            dteEmittedAt: cut.dte_emitted_at ?? null
        };
    }

    const [rows] = await pool.query('SELECT * FROM daily_cuts WHERE id = ?', [cutId]);
    if (rows.length === 0) return null;
    const cut = rows[0];
    const cleanStart = formatSqlDateOnly(cut.startDate) || '';
    const cleanEnd = formatSqlDateOnly(cut.endDate) || '';
    const congeladosData = safeJsonParse(cut.congeladosData, []) || [];
    const preparadosData = safeJsonParse(cut.preparadosData, []) || [];
    const servicesData = safeJsonParse(cut.servicesData, []) || [];
    const totalsData = safeJsonParse(cut.totalsData, {}) || {};
    return {
        ...cut,
        cutType: 'daily',
        startDate: cleanStart,
        endDate: cleanEnd,
        isLocked: Boolean(cut.isLocked),
        congeladosData,
        preparadosData,
        servicesData,
        totalsData,
        totals: totalsData,
        sipeSaleId: cut.sipe_sale_id ?? null,
        dteCodigoGeneracion: cut.dte_codigo_generacion ?? null,
        dteNumeroControl: cut.dte_numero_control ?? null,
        dteSelloRecepcion: cut.dte_sello_recepcion ?? null,
        dteStatus: cut.dte_status || 'UNBILLED',
        dteEmittedAt: cut.dte_emitted_at ?? null
    };
};

const ensureAuthenticated = (req, res, next) => {
    if (!req.user || !req.user.id) {
        return res.status(401).json({ error: 'No autenticado.' });
    }
    return next();
};

const requireBillingPermission = (action = 'view', { enforceCutType = false } = {}) => {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'No autenticado.' });
        }

        const method = String(req.method || 'POST').toUpperCase();
        const isPost = method === 'POST';

        if (enforceCutType) {
            // En solicitudes POST (preview, emit, reconcile) resolver cutType ESTRICTAMENTE desde req.body (nunca req.query)
            const rawCutType = isPost
                ? (req.body?.cutType ?? 'daily')
                : (req.body?.cutType ?? req.query?.cutType ?? 'daily');
            const isIns = String(rawCutType || 'daily').toLowerCase().includes('ins');
            req.billingCutType = isIns ? 'insurance' : 'daily';

            if (req.user.role === 'admin') {
                return next();
            }

            const perms = req.user.permissions || {};
            const canDaily = hasModulePermission(perms, 'summary2', action);
            const canInsurance = hasModulePermission(perms, 'insurance', action);

            if (isIns ? canInsurance : canDaily) {
                return next();
            }
            return res.status(403).json({
                error: `Acceso denegado. Se requiere permiso "${action}" en ${isIns ? 'Cortes de Seguro' : 'Cortes Diarios'} para facturación SIPE.`
            });
        }

        if (req.user.role === 'admin') {
            return next();
        }
        const perms = req.user.permissions || {};
        const canDaily = hasModulePermission(perms, 'summary2', action);
        const canInsurance = hasModulePermission(perms, 'insurance', action);

        if (canDaily || canInsurance) {
            return next();
        }
        return res.status(403).json({
            error: `Acceso denegado. Se requiere permiso "${action}" en Cortes Diarios o Cortes de Seguro para facturación SIPE.`
        });
    };
};

export const registerBillingRoutes = (router) => {
    router.get('/billing/contract-status', requireBillingPermission('view'), async (req, res) => {
        try {
            const sipeBillingService = await getSipeBillingService();
            const status = await sipeBillingService.checkSipeContractStatus();
            res.json(status);
        } catch (error) {
            console.error('Error checking SIPE contract status:', error);
            sendApiError(res, error);
        }
    });

    router.post('/billing/preview', requireBillingPermission('view', { enforceCutType: true }), async (req, res) => {
        try {
            const { cutId, options = {} } = req.body || {};
            const normalizedType = req.billingCutType
                || (String(req.body?.cutType ?? 'daily').toLowerCase().includes('ins') ? 'insurance' : 'daily');

            let cutData = req.body?.cutData || null;
            if (cutId) {
                cutData = await loadCutForBilling(normalizedType, cutId);
                if (!cutData) {
                    return res.status(404).json({ error: `Corte (${normalizedType}) con ID '${cutId}' no encontrado.` });
                }
            } else if (!cutData) {
                return res.status(400).json({ error: 'Se requiere cutId o cutData para generar la vista previa del DTE.' });
            }

            const safeOptions = sanitizeBillingOptions(options, req.user);
            safeOptions.ivaRate = await getInternalIvaRate();

            const sipeBillingService = await getSipeBillingService();
            let contractStatus = null;
            if (typeof sipeBillingService.checkSipeContractStatus === 'function') {
                try {
                    contractStatus = await sipeBillingService.checkSipeContractStatus();
                } catch {
                    contractStatus = null;
                }
            }

            const preview = await sipeBillingService.buildCutDtePayload({
                cutId,
                cutType: normalizedType,
                cutData,
                cut: cutData,
                options: safeOptions,
                contractStatus
            });

            res.json({
                success: true,
                cutId: cutData.id || cutId,
                cutType: normalizedType,
                ...preview,
                contractStatus: preview?.contractStatus || contractStatus
            });
        } catch (error) {
            console.error('Error building DTE preview:', error);
            sendApiError(res, error);
        }
    });

    router.post('/billing/emit', ensureAuthenticated, requireBillingPermission('edit', { enforceCutType: true }), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const ip = extractClientIp(req);

        try {
            const { cutId, options = {} } = req.body || {};
            const effectiveCutId = String(cutId || req.body?.cutData?.id || '').trim();
            if (!effectiveCutId) {
                return res.status(400).json({ error: 'El identificador del corte (cutId) es obligatorio para emitir DTE.' });
            }

            const normalizedType = req.billingCutType
                || (String(req.body?.cutType ?? 'daily').toLowerCase().includes('ins') ? 'insurance' : 'daily');

            // Cargar siempre el corte desde BD (nunca aceptar cutData fabricado desde el cliente)
            const dbCut = await loadCutForBilling(normalizedType, effectiveCutId);
            if (!dbCut) {
                return res.status(404).json({ error: `Corte (${normalizedType}) con ID '${effectiveCutId}' no encontrado.` });
            }

            const safeOptions = sanitizeBillingOptions(options, req.user);
            const sipeBillingService = await getSipeBillingService();
            const emitResult = await sipeBillingService.emitCutToSipe({
                cutId: effectiveCutId,
                cutType: normalizedType,
                options: safeOptions,
                user: { ...req.user, ip }
            });

            const numeroControl = emitResult?.dteNumeroControl || emitResult?.numeroControl || emitResult?.dte?.identificacion?.numeroControl || '';
            const codigoGeneracion = emitResult?.dteCodigoGeneracion || emitResult?.codigoGeneracion || emitResult?.dte?.identificacion?.codigoGeneracion || '';
            const sipeSaleId = emitResult?.sipeSaleId || emitResult?.saleId || null;

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'EMIT_SIPE_DTE',
                module: normalizedType === 'insurance' ? 'insurance' : 'summary2',
                details: `Emisión de DTE 03 en SIPE para corte ${normalizedType === 'insurance' ? 'de seguro' : 'diario'} ID '${effectiveCutId}' (Estado: ${emitResult?.dteStatus || 'N/A'}, Control: ${numeroControl || 'N/A'}, Gen: ${codigoGeneracion || 'N/A'}, Venta SIPE #${sipeSaleId || 'N/A'})`,
                ip
            });

            try {
                await pool.query(
                    `INSERT INTO audit_logs (id, user_id, username, action, module, details, metadata, ip_address)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        randomUUID(),
                        actorId,
                        actor,
                        'EMIT_DTE_SIPE',
                        normalizedType === 'insurance' ? 'insurance' : 'summary2',
                        `DTE 03 emitido para corte ${effectiveCutId} (${numeroControl})`,
                        JSON.stringify({ cutId: effectiveCutId, cutType: normalizedType, sipeSaleId, codigoGeneracion, numeroControl }),
                        ip
                    ]
                );
            } catch (auditErr) {
                console.warn('Warning writing to audit_logs:', auditErr.message);
            }

            try {
                await pool.query(
                    'INSERT INTO notifications (id, userId, title, message, type) VALUES (?, ?, ?, ?, ?)',
                    [
                        randomUUID(),
                        null,
                        'DTE 03 Emitido en SIPE',
                        `Se emitió el Comprobante de Crédito Fiscal (DTE 03) ${numeroControl || codigoGeneracion} para el corte ${normalizedType === 'insurance' ? 'de seguro' : 'diario'} (${effectiveCutId}) por ${actor}.`,
                        'success'
                    ]
                );
            } catch (notifErr) {
                console.warn('Warning writing DTE notification:', notifErr.message);
            }

            res.json({
                success: true,
                ...emitResult
            });
        } catch (error) {
            console.error('Error emitting DTE to SIPE:', error);
            const inferredStatus = error?.statusCode
                || (error?.code === 'ALREADY_EMITTED' || error?.code === 'CONTRACT_DRIFT_DETECTED' || error?.code === 'CUT_NOT_LOCKED' || error?.message?.includes('ya fue facturado') || error?.message?.includes('EMITTED') ? 409 : 500);
            if (inferredStatus >= 400 && inferredStatus < 500) {
                return res.status(inferredStatus).json({
                    error: error.message,
                    ...(error.code ? { code: error.code } : {}),
                    ...(error.existingDte ? { existingDte: error.existingDte } : {}),
                    ...(error.driftDetails ? { driftDetails: error.driftDetails } : {})
                });
            }
            sendApiError(res, error, 'Error al emitir DTE en SIPE', inferredStatus);
        }
    });

    router.post('/billing/reconcile/:cutId', ensureAuthenticated, requireAdmin, async (req, res) => {
        const actor = req.user?.username || 'admin';
        const actorId = req.user?.id || null;
        const ip = extractClientIp(req);

        try {
            const cutId = String(req.params.cutId || '').trim();
            if (!cutId) {
                return res.status(400).json({ error: 'El identificador del corte (cutId) es obligatorio.' });
            }

            // Resolver cutType estrictamente desde req.body (nunca req.query)
            const normalizedType = String(req.body?.cutType ?? 'daily').toLowerCase().includes('ins')
                ? 'insurance'
                : 'daily';
            req.billingCutType = normalizedType;

            const sipeBillingService = await getSipeBillingService();
            const result = await sipeBillingService.reconcileCutEmission(cutId, normalizedType, actor);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'RECONCILE_SIPE_DTE',
                module: normalizedType === 'insurance' ? 'insurance' : 'summary2',
                details: `Conciliación SIPE para corte ${normalizedType === 'insurance' ? 'de seguro' : 'diario'} ID '${cutId}': ${result.outcome} (Estado resultante: ${result.dteStatus}${result.dteNumeroControl ? `, Control: ${result.dteNumeroControl}` : ''})`,
                ip
            });

            return res.json(result);
        } catch (error) {
            console.error('Error reconciling SIPE DTE:', error);
            const status = error?.statusCode || 500;
            if (status >= 400 && status < 500) {
                return res.status(status).json({
                    error: error.message,
                    ...(error.code ? { code: error.code } : {})
                });
            }
            return sendApiError(res, error, 'Error al conciliar emisión DTE en SIPE', status);
        }
    });

    router.get('/billing/history', requireBillingPermission('view'), async (req, res) => {
        try {
            const includeUnbilled = req.query.includeUnbilled === 'true' || req.query.all === 'true';
            const whereClause = includeUnbilled
                ? '1=1'
                : "dte_status IS NOT NULL AND dte_status != 'UNBILLED'";

            const isAdmin = req.user?.role === 'admin';
            const perms = req.user?.permissions || {};
            const canDaily = isAdmin || hasModulePermission(perms, 'summary2', 'view') || hasModulePermission(perms, 'summary', 'view');
            const canInsurance = isAdmin || hasModulePermission(perms, 'insurance', 'view');

            const [dailyRows, insuranceRows] = await Promise.all([
                canDaily
                    ? pool.query(`
                        SELECT id, title, clientName, startDate, endDate, isLocked, totalsData,
                               sipe_sale_id, dte_codigo_generacion, dte_numero_control,
                               dte_sello_recepcion, dte_status, dte_emitted_at, created_by, created_at
                        FROM daily_cuts
                        WHERE ${whereClause}
                        ORDER BY COALESCE(dte_emitted_at, created_at) DESC
                    `).then(([rows]) => rows)
                    : Promise.resolve([]),
                canInsurance
                    ? pool.query(`
                        SELECT id, title, customerName, warehouseName, startDate, cutoffDate, premiumRate, isLocked, totalsData,
                               sipe_sale_id, dte_codigo_generacion, dte_numero_control,
                               dte_sello_recepcion, dte_status, dte_emitted_at, created_by, created_at
                        FROM insurance_cuts
                        WHERE ${whereClause}
                        ORDER BY COALESCE(dte_emitted_at, created_at) DESC
                    `).then(([rows]) => rows)
                    : Promise.resolve([])
            ]);

            const formatDaily = dailyRows.map(r => {
                const totals = safeJsonParse(r.totalsData, {}) || {};
                const cleanStart = formatSqlDateOnly(r.startDate) || '';
                const cleanEnd = formatSqlDateOnly(r.endDate) || '';
                return {
                    id: r.id,
                    cutId: r.id,
                    cutType: 'daily',
                    title: r.title,
                    clientName: r.clientName,
                    startDate: cleanStart,
                    endDate: cleanEnd,
                    isLocked: Boolean(r.isLocked),
                    totals,
                    sipeSaleId: r.sipe_sale_id ?? null,
                    dteCodigoGeneracion: r.dte_codigo_generacion ?? null,
                    dteNumeroControl: r.dte_numero_control ?? null,
                    dteSelloRecepcion: r.dte_sello_recepcion ?? null,
                    dteStatus: r.dte_status || 'UNBILLED',
                    dteEmittedAt: r.dte_emitted_at ?? null,
                    created_by: r.created_by,
                    created_at: r.created_at
                };
            });

            const formatInsurance = insuranceRows.map(r => {
                const totals = safeJsonParse(r.totalsData, {}) || {};
                const cleanStart = formatSqlDateOnly(r.startDate);
                const cleanCutoff = formatSqlDateOnly(r.cutoffDate) || '';
                return {
                    id: r.id,
                    cutId: r.id,
                    cutType: 'insurance',
                    title: r.title,
                    clientName: r.customerName,
                    warehouseName: r.warehouseName,
                    startDate: cleanStart,
                    endDate: cleanCutoff,
                    cutoffDate: cleanCutoff,
                    premiumRate: (r.premiumRate !== null && r.premiumRate !== undefined && r.premiumRate !== '')
                        ? Number(r.premiumRate)
                        : 0.10,
                    isLocked: Boolean(r.isLocked),
                    totals,
                    sipeSaleId: r.sipe_sale_id ?? null,
                    dteCodigoGeneracion: r.dte_codigo_generacion ?? null,
                    dteNumeroControl: r.dte_numero_control ?? null,
                    dteSelloRecepcion: r.dte_sello_recepcion ?? null,
                    dteStatus: r.dte_status || 'UNBILLED',
                    dteEmittedAt: r.dte_emitted_at ?? null,
                    created_by: r.created_by,
                    created_at: r.created_at
                };
            });

            const combined = [...formatDaily, ...formatInsurance].sort((a, b) => {
                const dateA = new Date(a.dteEmittedAt || a.created_at || 0).getTime();
                const dateB = new Date(b.dteEmittedAt || b.created_at || 0).getTime();
                return dateB - dateA;
            });

            res.json(combined);
        } catch (error) {
            console.error('Error fetching billing history:', error);
            sendApiError(res, error);
        }
    });
};
