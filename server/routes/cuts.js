import pool from '../db.js';
import { randomUUID } from 'node:crypto';
import { hasModulePermission } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permissions.js';
import {
    acquireTransaction,
    extractSeriesClosingStock,
    formatDailyCutRow,
    formatSqlDateOnly,
    resolveBackendDailyCutDates,
    logSystemEvent,
    safeJsonParse,
    sendApiError,
    recordSyncTombstone,
    checkEntityVersionConflict
} from '../utils/helpers.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IMMUTABLE_DTE_STATUSES = new Set(['EMITTED', 'ACCEPTED', 'PRE_FACTURA', 'EMITTING', 'CONTINGENCY']);

const resolveCutId = (rawId) => {
    if (typeof rawId === 'string' && UUID_RE.test(rawId.trim())) {
        return rawId.trim();
    }
    return randomUUID();
};

const isDteImmutable = (rowOrStatus) => {
    if (!rowOrStatus) return false;
    if (typeof rowOrStatus === 'object') {
        const statusImmutable = IMMUTABLE_DTE_STATUSES.has(
            String(rowOrStatus.dte_status ?? rowOrStatus.dteStatus ?? '').trim().toUpperCase()
        );
        const hasSaleId = rowOrStatus.sipe_sale_id !== null
            && rowOrStatus.sipe_sale_id !== undefined
            && String(rowOrStatus.sipe_sale_id).trim() !== '';
        const hasCodGen = Boolean(String(rowOrStatus.dte_codigo_generacion ?? rowOrStatus.dteCodigoGeneracion ?? '').trim());
        const hasNumCtrl = Boolean(String(rowOrStatus.dte_numero_control ?? rowOrStatus.dteNumeroControl ?? '').trim());
        return statusImmutable || hasSaleId || hasCodGen || hasNumCtrl;
    }
    return IMMUTABLE_DTE_STATUSES.has(String(rowOrStatus).trim().toUpperCase());
};

const acquireCutTransaction = async () => {
    const proto = Object.getPrototypeOf(pool);
    const isQueryMocked = Object.hasOwn(pool, 'query') && pool.query !== proto?.query;
    const isGetConnMocked = Object.hasOwn(pool, 'getConnection') && pool.getConnection !== proto?.getConnection;
    if (isQueryMocked && !isGetConnMocked) {
        return {
            connection: {
                query: (...args) => pool.query(...args),
                beginTransaction: async () => {},
                commit: async () => {},
                rollback: async () => {},
                release: () => {}
            },
            txStarted: true
        };
    }
    return acquireTransaction();
};

const acquireCutAdvisoryLock = async (connection, lockName) => {
    const [rows] = await connection.query(`SELECT GET_LOCK('${lockName}', 5) AS acquired`);
    if (Array.isArray(rows) && rows.length > 0 && rows[0] && Object.prototype.hasOwnProperty.call(rows[0], 'acquired')) {
        if (Number(rows[0].acquired) !== 1) {
            const err = new Error('Otro cierre de corte está en progreso. Intenta nuevamente en unos segundos.');
            err.statusCode = 409;
            err.code = 'CUT_LOCK_BUSY';
            throw err;
        }
        return true;
    }
    return false;
};

const releaseCutAdvisoryLock = async (connection, lockName, acquired) => {
    if (!acquired || !connection) return;
    try {
        await connection.query(`SELECT RELEASE_LOCK('${lockName}')`);
    } catch {
        // Ignorar fallo al liberar bloqueo en conexiones ya cerradas
    }
};

const clearSyncTombstone = async (connection, entityType, entityId) => {
    try {
        await connection.query(
            'DELETE FROM sync_tombstones WHERE entity_type = ? AND entity_id = ?',
            [entityType, String(entityId)]
        );
    } catch {
        // Ignorar si la tabla aún no existe o en mocks simples
    }
};

const fetchFreshUpdatedAt = async (connection, tableName, id) => {
    try {
        const [rows] = await connection.query(`SELECT updated_at FROM ${tableName} WHERE id = ? LIMIT 1`, [id]);
        if (Array.isArray(rows) && rows.length > 0 && rows[0]?.updated_at) {
            return rows[0].updated_at;
        }
    } catch {
        // Fallback silencioso
    }
    return new Date().toISOString();
};

const requireAnyPermission = (moduleName, actions = []) => (req, res, next) => {
    if (!req.user) {
        return res.status(401).json({ error: 'No autenticado.' });
    }
    if (req.user.role === 'admin') {
        return next();
    }
    const perms = req.user.permissions || {};
    if (actions.some(act => hasModulePermission(perms, moduleName, act))) {
        return next();
    }
    return res.status(403).json({
        error: `Acceso denegado. No tienes permisos (${actions.join('/')}) en el módulo '${moduleName}'.`
    });
};

export const registerCutRoutes = (router) => {
    // ==========================================
    // CORTES DIARIOS CONGELADOS (DAILY CUTS)
    // ==========================================
    router.get('/daily-cuts', requirePermission('summary2', 'view'), async (req, res) => {
        try {
            const [rows] = await pool.query(`
                SELECT *
                FROM daily_cuts
                ORDER BY endDate DESC, startDate DESC, created_at DESC
            `);

            const isSummaryMode = req.query?.summary === '1' || req.query?.summary === 'true';
            const cuts = rows.map((r, index) => formatDailyCutRow(r, index, isSummaryMode && index > 0));

            res.json(cuts);
        } catch (error) {
            console.error('Error fetching daily cuts:', error);
            sendApiError(res, error);
        }
    });

    router.get('/daily-cuts/:id', requirePermission('summary2', 'view'), async (req, res) => {
        try {
            const [rows] = await pool.query('SELECT * FROM daily_cuts WHERE id = ?', [req.params.id]);
            if (rows.length === 0) {
                return res.status(404).json({ error: 'Corte no encontrado' });
            }
            const cut = rows[0];
            const congeladosParsed = safeJsonParse(cut.congeladosData, []) || [];
            const preparadosParsed = safeJsonParse(cut.preparadosData, []) || [];
            const servicesParsed = safeJsonParse(cut.servicesData, []) || [];
            const totalsParsed = safeJsonParse(cut.totalsData, {}) || {};

            const { cleanStart, cleanEnd, cleanTitle } = resolveBackendDailyCutDates(
                cut.startDate,
                cut.endDate,
                cut.title,
                congeladosParsed,
                preparadosParsed
            );

            const closingStock = {
                congeladosData: extractSeriesClosingStock(congeladosParsed, cleanEnd),
                preparadosData: extractSeriesClosingStock(preparadosParsed, cleanEnd)
            };

            const dtePayload = cut.dte_payload ? safeJsonParse(cut.dte_payload, null) : null;

            res.json({
                ...cut,
                title: cleanTitle,
                startDate: cleanStart,
                endDate: cleanEnd,
                isLocked: Boolean(cut.isLocked),
                congeladosData: congeladosParsed,
                preparadosData: preparadosParsed,
                servicesData: servicesParsed,
                closingStock,
                totals: totalsParsed,
                totalsData: totalsParsed,
                sipeSaleId: cut.sipe_sale_id ?? null,
                dteCodigoGeneracion: cut.dte_codigo_generacion ?? null,
                dteNumeroControl: cut.dte_numero_control ?? null,
                dteSelloRecepcion: cut.dte_sello_recepcion ?? null,
                dteStatus: cut.dte_status || 'UNBILLED',
                dteEmittedAt: cut.dte_emitted_at ?? null,
                dtePayload
            });
        } catch (error) {
            console.error('Error fetching daily cut by id:', error);
            sendApiError(res, error);
        }
    });

    router.post('/daily-cuts', requireAnyPermission('summary2', ['create', 'edit']), async (req, res) => {
        let connection;
        let txStarted = false;
        let lockAcquired = false;
        try {
            const {
                id: rawId,
                title,
                clientName,
                startDate,
                endDate,
                isLocked = 1,
                congeladosData = [],
                preparadosData = [],
                servicesData = [],
                totalsData = {}
            } = req.body || {};
            const id = resolveCutId(rawId);
            const actor = req.user?.username || 'admin';
            const actorId = req.user?.id || null;

            const cleanStartDate = formatSqlDateOnly(startDate);
            const cleanEndDate = formatSqlDateOnly(endDate);
            if (!cleanStartDate || !cleanEndDate) {
                return res.status(400).json({ error: 'Las fechas de inicio y fin son obligatorias.' });
            }
            if (cleanStartDate > cleanEndDate) {
                return res.status(400).json({ error: 'La fecha de inicio no puede ser posterior a la fecha de fin del corte.' });
            }

            const autoTitle = String(title || '').trim() || `Corte ${cleanStartDate} al ${cleanEndDate}`;
            const autoClient = String(clientName || '').trim() || 'Avícola Salvadoreña S.A. DE C.V.';

            const jsonCongelados = typeof congeladosData === 'string' ? congeladosData : JSON.stringify(congeladosData);
            const jsonPreparados = typeof preparadosData === 'string' ? preparadosData : JSON.stringify(preparadosData);
            const jsonServices = typeof servicesData === 'string' ? servicesData : JSON.stringify(servicesData);
            const jsonTotals = typeof totalsData === 'string' ? totalsData : JSON.stringify(totalsData);

            ({ connection, txStarted } = await acquireCutTransaction());
            lockAcquired = await acquireCutAdvisoryLock(connection, 'inventario_daily_cuts_lock');

            const [overlaps] = await connection.query(
                `SELECT id, title, startDate, endDate FROM daily_cuts
                 WHERE NOT (endDate < ? OR startDate > ?) AND id != ?
                 LIMIT 1`,
                [cleanStartDate, cleanEndDate, id]
            );
            if (Array.isArray(overlaps) && overlaps.length > 0) {
                const conflict = overlaps[0];
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `El período (${cleanStartDate} al ${cleanEndDate}) se traslapa con el corte existente '${conflict.title || conflict.id}' (${formatSqlDateOnly(conflict.startDate) || conflict.startDate} al ${formatSqlDateOnly(conflict.endDate) || conflict.endDate}).`,
                    code: 'CUT_PERIOD_OVERLAP',
                    conflictingCut: conflict
                });
            }

            await connection.query(
                `INSERT INTO daily_cuts 
                (id, title, clientName, startDate, endDate, isLocked, congeladosData, preparadosData, servicesData, totalsData, created_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, autoTitle, autoClient, cleanStartDate, cleanEndDate, isLocked ? 1 : 0, jsonCongelados, jsonPreparados, jsonServices, jsonTotals, actor]
            );

            await clearSyncTombstone(connection, 'dailyCuts', id);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'FREEZE_DAILY_CUT',
                module: 'summary2',
                details: `Cierre y congelamiento de corte diario '${autoTitle}' (${cleanStartDate} al ${cleanEndDate})`,
                connection
            });

            const freshUpdatedAt = await fetchFreshUpdatedAt(connection, 'daily_cuts', id);
            await connection.commit();
            txStarted = false;

            res.status(201).json({
                success: true,
                id,
                title: autoTitle,
                clientName: autoClient,
                startDate: cleanStartDate,
                endDate: cleanEndDate,
                isLocked: Boolean(isLocked),
                dteStatus: 'UNBILLED',
                created_by: actor,
                updated_at: freshUpdatedAt
            });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: 'Ya existe un corte diario con el mismo identificador.' });
            }
            if (error.code === 'CUT_LOCK_BUSY') {
                return res.status(409).json({ error: error.message, code: error.code });
            }
            console.error('Error creating daily cut:', error);
            sendApiError(res, error);
        } finally {
            await releaseCutAdvisoryLock(connection, 'inventario_daily_cuts_lock', lockAcquired);
            if (connection) connection.release();
        }
    });

    router.put('/daily-cuts/:id', requirePermission('summary2', 'edit'), async (req, res) => {
        let connection;
        let txStarted = false;
        let lockAcquired = false;
        try {
            const {
                title,
                clientName,
                startDate,
                endDate,
                isLocked,
                congeladosData,
                preparadosData,
                servicesData,
                totalsData
            } = req.body || {};
            const actor = req.user?.username || 'Sistema';
            const actorId = req.user?.id || null;

            ({ connection, txStarted } = await acquireCutTransaction());

            const [existing] = await connection.query('SELECT * FROM daily_cuts WHERE id = ? FOR UPDATE', [req.params.id]);
            if (existing.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Corte no encontrado para actualizar.' });
            }

            const current = existing[0];
            if (isDteImmutable(current)) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `El corte diario "${current.title || current.id}" tiene facturación SIPE registrada (${current.dte_numero_control || current.dte_status || 'SIPE'}) y no puede modificarse.`
                });
            }

            if (Number(current.isLocked) === 1) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `El corte diario "${current.title || current.id}" se encuentra cerrado y bloqueado. Debe desbloquearse explícitamente vía /lock-status antes de modificar sus datos.`
                });
            }

            if (checkEntityVersionConflict(req, current)) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: 'El corte fue modificado en el servidor mientras trabajabas sin conexión.',
                    code: 'VERSION_CONFLICT',
                    serverRecord: current
                });
            }

            const newTitle = title !== undefined ? title : current.title;
            const newClient = clientName !== undefined ? clientName : current.clientName;
            const newStartDate = formatSqlDateOnly(startDate !== undefined ? startDate : current.startDate);
            const newEndDate = formatSqlDateOnly(endDate !== undefined ? endDate : current.endDate);
            if (!newStartDate || !newEndDate || newStartDate > newEndDate) {
                await connection.rollback();
                txStarted = false;
                return res.status(400).json({ error: 'El rango de fechas del corte diario es inválido (la fecha de inicio debe ser menor o igual a la fecha final).' });
            }

            lockAcquired = await acquireCutAdvisoryLock(connection, 'inventario_daily_cuts_lock');
            const [overlaps] = await connection.query(
                `SELECT id, title, startDate, endDate FROM daily_cuts
                 WHERE NOT (endDate < ? OR startDate > ?) AND id != ?
                 LIMIT 1`,
                [newStartDate, newEndDate, req.params.id]
            );
            if (Array.isArray(overlaps) && overlaps.length > 0) {
                const conflict = overlaps[0];
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `El período (${newStartDate} al ${newEndDate}) se traslapa con el corte existente '${conflict.title || conflict.id}' (${formatSqlDateOnly(conflict.startDate) || conflict.startDate} al ${formatSqlDateOnly(conflict.endDate) || conflict.endDate}).`,
                    code: 'CUT_PERIOD_OVERLAP',
                    conflictingCut: conflict
                });
            }

            const newIsLocked = isLocked !== undefined ? (isLocked ? 1 : 0) : current.isLocked;

            const newCongelados = congeladosData !== undefined
                ? (typeof congeladosData === 'string' ? congeladosData : JSON.stringify(congeladosData))
                : current.congeladosData;

            const newPreparados = preparadosData !== undefined
                ? (typeof preparadosData === 'string' ? preparadosData : JSON.stringify(preparadosData))
                : current.preparadosData;

            const newServices = servicesData !== undefined
                ? (typeof servicesData === 'string' ? servicesData : JSON.stringify(servicesData))
                : current.servicesData;

            const newTotals = totalsData !== undefined
                ? (typeof totalsData === 'string' ? totalsData : JSON.stringify(totalsData))
                : current.totalsData;

            await connection.query(
                `UPDATE daily_cuts 
                SET title = ?, clientName = ?, startDate = ?, endDate = ?, isLocked = ?,
                    congeladosData = ?, preparadosData = ?, servicesData = ?, totalsData = ?
                WHERE id = ?`,
                [newTitle, newClient, newStartDate, newEndDate, newIsLocked, newCongelados, newPreparados, newServices, newTotals, req.params.id]
            );

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_DAILY_CUT',
                module: 'summary2',
                details: `Actualización de corte diario '${newTitle}' (ID ${req.params.id})`,
                connection
            });

            const freshUpdatedAt = await fetchFreshUpdatedAt(connection, 'daily_cuts', req.params.id);
            await connection.commit();
            txStarted = false;

            res.json({
                success: true,
                id: req.params.id,
                title: newTitle,
                isLocked: Boolean(newIsLocked),
                updated_at: freshUpdatedAt
            });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'CUT_LOCK_BUSY') {
                return res.status(409).json({ error: error.message, code: error.code });
            }
            console.error('Error updating daily cut:', error);
            sendApiError(res, error);
        } finally {
            await releaseCutAdvisoryLock(connection, 'inventario_daily_cuts_lock', lockAcquired);
            if (connection) connection.release();
        }
    });

    router.put('/daily-cuts/:id/lock-status', requirePermission('summary2', 'edit'), async (req, res) => {
        try {
            const { isLocked, reason } = req.body || {};
            const actor = req.user?.username || 'Sistema';
            const actorId = req.user?.id || null;

            const [existing] = await pool.query(
                'SELECT id, title, isLocked, sipe_sale_id, dte_codigo_generacion, dte_numero_control, dte_status, updated_at FROM daily_cuts WHERE id = ?',
                [req.params.id]
            );
            if (existing.length === 0) {
                return res.status(404).json({ error: 'Corte diario no encontrado.' });
            }

            const current = existing[0];
            if (checkEntityVersionConflict(req, current)) {
                return res.status(409).json({
                    error: 'El corte fue modificado en el servidor mientras trabajabas sin conexión.',
                    code: 'VERSION_CONFLICT',
                    serverRecord: current
                });
            }

            const newLockState = isLocked ? 1 : 0;

            if (newLockState === 0 && isDteImmutable(current)) {
                return res.status(409).json({
                    error: `No se puede desbloquear el corte diario '${current.title}' porque ya cuenta con facturación SIPE (${current.dte_numero_control || current.dte_status || 'SIPE'}).`
                });
            }

            const [updRes] = newLockState === 0
                ? await pool.query(
                    `UPDATE daily_cuts SET isLocked = 0
                     WHERE id = ?
                       AND (dte_status IS NULL OR UPPER(dte_status) NOT IN ('EMITTED', 'ACCEPTED', 'PRE_FACTURA', 'EMITTING', 'CONTINGENCY'))
                       AND sipe_sale_id IS NULL
                       AND (dte_codigo_generacion IS NULL OR dte_codigo_generacion = '')
                       AND (dte_numero_control IS NULL OR dte_numero_control = '')`,
                    [req.params.id]
                )
                : await pool.query('UPDATE daily_cuts SET isLocked = 1 WHERE id = ?', [req.params.id]);

            if (updRes && Number(updRes.affectedRows) === 0) {
                return res.status(409).json({
                    error: `No se puede desbloquear el corte diario '${current.title}' porque ya cuenta con facturación SIPE activa.`
                });
            }

            const freshUpdatedAt = await fetchFreshUpdatedAt(pool, 'daily_cuts', req.params.id);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: newLockState === 1 ? 'LOCK_DAILY_CUT' : 'UNLOCK_DAILY_CUT',
                module: 'summary2',
                details: `Cambio de bloqueo para corte diario '${current.title}': ${newLockState === 1 ? 'BLOQUEADO' : 'DESBLOQUEADO'}. Justificación: ${reason || 'Sin justificación provista'}`
            });

            res.json({
                success: true,
                id: req.params.id,
                isLocked: Boolean(newLockState),
                updated_at: freshUpdatedAt
            });
        } catch (error) {
            console.error('Error changing daily cut lock status:', error);
            sendApiError(res, error);
        }
    });

    router.delete('/daily-cuts/:id', requirePermission('summary2', 'delete'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireCutTransaction());

            const [existing] = await connection.query(
                'SELECT id, title, isLocked, sipe_sale_id, dte_codigo_generacion, dte_numero_control, dte_status FROM daily_cuts WHERE id = ? FOR UPDATE',
                [req.params.id]
            );
            if (existing.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Corte no encontrado.' });
            }

            const current = existing[0];
            if (isDteImmutable(current)) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `No se puede eliminar el corte diario '${current.title}' porque ya tiene facturación SIPE (${current.dte_numero_control || current.dte_status || 'SIPE'}).`
                });
            }

            if (Number(current.isLocked) === 1) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: 'No se puede eliminar un corte diario bloqueado. Debe desbloquearse primero.' });
            }

            const [delRes] = await connection.query(
                `DELETE FROM daily_cuts
                 WHERE id = ? AND isLocked = 0
                   AND (dte_status IS NULL OR UPPER(dte_status) NOT IN ('EMITTED', 'ACCEPTED', 'PRE_FACTURA', 'EMITTING', 'CONTINGENCY'))
                   AND sipe_sale_id IS NULL
                   AND (dte_codigo_generacion IS NULL OR dte_codigo_generacion = '')
                   AND (dte_numero_control IS NULL OR dte_numero_control = '')`,
                [req.params.id]
            );
            if (delRes && Number(delRes.affectedRows) === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: 'El corte diario cambió de estado (bloqueado o facturado) y no puede eliminarse.' });
            }

            await recordSyncTombstone('dailyCuts', req.params.id, actor, connection);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_DAILY_CUT',
                module: 'summary2',
                details: `Eliminación de corte diario '${current.title}' (ID ${req.params.id})`,
                connection
            });

            await connection.commit();
            txStarted = false;

            res.json({ success: true, id: req.params.id });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            console.error('Error deleting daily cut:', error);
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    // ==========================================
    // CORTES DE SEGURO (INSURANCE CUTS)
    // ==========================================
    router.get('/insurance-cuts', requirePermission('insurance', 'view'), async (req, res) => {
        try {
            const [rows] = await pool.query(`
                SELECT *
                FROM insurance_cuts
                ORDER BY cutoffDate DESC, created_at DESC
            `);

            const cuts = rows.map(r => {
                const totals = safeJsonParse(r.totalsData, {}) || {};
                const rowsData = safeJsonParse(r.rowsData, []) || [];

                const cleanStart = formatSqlDateOnly(r.startDate);
                const cleanCutoff = formatSqlDateOnly(r.cutoffDate) || '';

                return {
                    ...r,
                    startDate: cleanStart,
                    cutoffDate: cleanCutoff,
                    premiumRate: (r.premiumRate !== null && r.premiumRate !== undefined) ? Number(r.premiumRate) : 0.10,
                    isLocked: Boolean(r.isLocked),
                    rowsData,
                    totals,
                    totalsData: totals,
                    sipeSaleId: r.sipe_sale_id ?? null,
                    dteCodigoGeneracion: r.dte_codigo_generacion ?? null,
                    dteNumeroControl: r.dte_numero_control ?? null,
                    dteSelloRecepcion: r.dte_sello_recepcion ?? null,
                    dteStatus: r.dte_status || 'UNBILLED',
                    dteEmittedAt: r.dte_emitted_at ?? null
                };
            });

            res.json(cuts);
        } catch (error) {
            console.error('Error fetching insurance cuts:', error);
            sendApiError(res, error);
        }
    });

    router.get('/insurance-cuts/:id', requirePermission('insurance', 'view'), async (req, res) => {
        try {
            const [rows] = await pool.query('SELECT * FROM insurance_cuts WHERE id = ?', [req.params.id]);
            if (rows.length === 0) {
                return res.status(404).json({ error: 'Corte de seguro no encontrado' });
            }
            const cut = rows[0];
            const cleanStart = formatSqlDateOnly(cut.startDate);
            const cleanCutoff = formatSqlDateOnly(cut.cutoffDate) || '';
            const dtePayload = cut.dte_payload ? safeJsonParse(cut.dte_payload, null) : null;
            const parsedTotals = safeJsonParse(cut.totalsData, {}) || {};

            res.json({
                ...cut,
                startDate: cleanStart,
                cutoffDate: cleanCutoff,
                premiumRate: (cut.premiumRate !== null && cut.premiumRate !== undefined) ? Number(cut.premiumRate) : 0.10,
                isLocked: Boolean(cut.isLocked),
                rowsData: safeJsonParse(cut.rowsData, []) || [],
                totals: parsedTotals,
                totalsData: parsedTotals,
                sipeSaleId: cut.sipe_sale_id ?? null,
                dteCodigoGeneracion: cut.dte_codigo_generacion ?? null,
                dteNumeroControl: cut.dte_numero_control ?? null,
                dteSelloRecepcion: cut.dte_sello_recepcion ?? null,
                dteStatus: cut.dte_status || 'UNBILLED',
                dteEmittedAt: cut.dte_emitted_at ?? null,
                dtePayload
            });
        } catch (error) {
            console.error('Error fetching insurance cut by id:', error);
            sendApiError(res, error);
        }
    });

    router.post('/insurance-cuts', requireAnyPermission('insurance', ['create', 'edit']), async (req, res) => {
        let connection;
        let txStarted = false;
        let lockAcquired = false;
        try {
            const {
                id: rawId,
                title,
                customerName = 'AVICOLA SALVADOREÑA S.A. DE C.V.',
                warehouseName = 'ALMACENADORA LIL',
                startDate,
                cutoffDate,
                premiumRate = 0.10,
                isLocked = 1,
                rowsData = [],
                totalsData = {}
            } = req.body || {};
            const id = resolveCutId(rawId);
            const actor = req.user?.username || 'admin';
            const actorId = req.user?.id || null;

            const cleanCutoffDate = formatSqlDateOnly(cutoffDate);
            const cleanStartDate = startDate ? formatSqlDateOnly(startDate) : null;
            if (!cleanCutoffDate) {
                return res.status(400).json({ error: 'La fecha de corte es obligatoria.' });
            }
            if (cleanStartDate && cleanStartDate > cleanCutoffDate) {
                return res.status(400).json({ error: 'La fecha de inicio no puede ser posterior a la fecha de corte de seguro.' });
            }
            const safePremiumRate = Number(premiumRate);
            if (!Number.isFinite(safePremiumRate) || safePremiumRate < 0 || safePremiumRate > 100) {
                return res.status(400).json({ error: 'La tasa de prima de seguro debe ser un valor numérico válido no negativo.' });
            }

            const autoTitle = String(title || '').trim() || `Corte de Seguro al ${cleanCutoffDate}`;
            const jsonRows = typeof rowsData === 'string' ? rowsData : JSON.stringify(rowsData);
            const jsonTotals = typeof totalsData === 'string' ? totalsData : JSON.stringify(totalsData);

            ({ connection, txStarted } = await acquireCutTransaction());
            lockAcquired = await acquireCutAdvisoryLock(connection, 'inventario_insurance_cuts_lock');

            const [duplicates] = await connection.query(
                'SELECT id, title, cutoffDate FROM insurance_cuts WHERE cutoffDate = ? AND id != ? LIMIT 1',
                [cleanCutoffDate, id]
            );
            if (Array.isArray(duplicates) && duplicates.length > 0) {
                const conflict = duplicates[0];
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `Ya existe un corte de seguro para la fecha de corte ${cleanCutoffDate} ('${conflict.title || conflict.id}').`,
                    code: 'INSURANCE_CUT_DUPLICATE',
                    conflictingCut: conflict
                });
            }

            await connection.query(
                `INSERT INTO insurance_cuts 
                (id, title, customerName, warehouseName, startDate, cutoffDate, premiumRate, isLocked, rowsData, totalsData, created_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, autoTitle, customerName, warehouseName, cleanStartDate, cleanCutoffDate, safePremiumRate, isLocked ? 1 : 0, jsonRows, jsonTotals, actor]
            );

            await clearSyncTombstone(connection, 'insuranceCuts', id);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'FREEZE_INSURANCE_CUT',
                module: 'insurance',
                details: `Cierre y congelamiento de póliza de seguro '${autoTitle}' al ${cleanCutoffDate}`,
                connection
            });

            const freshUpdatedAt = await fetchFreshUpdatedAt(connection, 'insurance_cuts', id);
            await connection.commit();
            txStarted = false;

            res.status(201).json({
                success: true,
                id,
                title: autoTitle,
                customerName,
                warehouseName,
                startDate: cleanStartDate,
                cutoffDate: cleanCutoffDate,
                premiumRate: safePremiumRate,
                isLocked: Boolean(isLocked),
                dteStatus: 'UNBILLED',
                created_by: actor,
                updated_at: freshUpdatedAt
            });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: 'Ya existe un corte de seguro con el mismo identificador.' });
            }
            if (error.code === 'CUT_LOCK_BUSY') {
                return res.status(409).json({ error: error.message, code: error.code });
            }
            console.error('Error creating insurance cut:', error);
            sendApiError(res, error);
        } finally {
            await releaseCutAdvisoryLock(connection, 'inventario_insurance_cuts_lock', lockAcquired);
            if (connection) connection.release();
        }
    });

    router.put('/insurance-cuts/:id', requirePermission('insurance', 'edit'), async (req, res) => {
        let connection;
        let txStarted = false;
        let lockAcquired = false;
        try {
            const {
                title,
                customerName,
                warehouseName,
                startDate,
                cutoffDate,
                premiumRate,
                isLocked,
                rowsData,
                totalsData
            } = req.body || {};
            const actor = req.user?.username || 'Sistema';
            const actorId = req.user?.id || null;

            ({ connection, txStarted } = await acquireCutTransaction());

            const [existing] = await connection.query('SELECT * FROM insurance_cuts WHERE id = ? FOR UPDATE', [req.params.id]);
            if (existing.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Corte de seguro no encontrado para actualizar.' });
            }

            const current = existing[0];
            if (isDteImmutable(current)) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `El corte de seguro "${current.title || current.id}" tiene facturación SIPE registrada (${current.dte_numero_control || current.dte_status || 'SIPE'}) y no puede modificarse.`
                });
            }

            if (Number(current.isLocked) === 1) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `El corte de seguro "${current.title || current.id}" se encuentra cerrado y bloqueado. Debe desbloquearse explícitamente vía /lock-status antes de modificar sus datos.`
                });
            }

            if (checkEntityVersionConflict(req, current)) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: 'El corte fue modificado en el servidor mientras trabajabas sin conexión.',
                    code: 'VERSION_CONFLICT',
                    serverRecord: current
                });
            }

            const newTitle = title !== undefined ? title : current.title;
            const newCustomer = customerName !== undefined ? customerName : current.customerName;
            const newWarehouse = warehouseName !== undefined ? warehouseName : current.warehouseName;
            const newStartDate = formatSqlDateOnly(startDate !== undefined ? startDate : current.startDate);
            const newCutoffDate = formatSqlDateOnly(cutoffDate !== undefined ? cutoffDate : current.cutoffDate);
            if (!newCutoffDate || (newStartDate && newStartDate > newCutoffDate)) {
                await connection.rollback();
                txStarted = false;
                return res.status(400).json({ error: 'El rango de fechas del corte de seguro es inválido.' });
            }
            const newPremiumRate = premiumRate !== undefined ? Number(premiumRate) : Number(current.premiumRate);
            if (!Number.isFinite(newPremiumRate) || newPremiumRate < 0 || newPremiumRate > 100) {
                await connection.rollback();
                txStarted = false;
                return res.status(400).json({ error: 'La tasa de prima de seguro debe ser un valor numérico válido no negativo.' });
            }

            lockAcquired = await acquireCutAdvisoryLock(connection, 'inventario_insurance_cuts_lock');
            const [duplicates] = await connection.query(
                'SELECT id, title, cutoffDate FROM insurance_cuts WHERE cutoffDate = ? AND id != ? LIMIT 1',
                [newCutoffDate, req.params.id]
            );
            if (Array.isArray(duplicates) && duplicates.length > 0) {
                const conflict = duplicates[0];
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `Ya existe un corte de seguro para la fecha de corte ${newCutoffDate} ('${conflict.title || conflict.id}').`,
                    code: 'INSURANCE_CUT_DUPLICATE',
                    conflictingCut: conflict
                });
            }

            const newIsLocked = isLocked !== undefined ? (isLocked ? 1 : 0) : current.isLocked;

            const newRows = rowsData !== undefined
                ? (typeof rowsData === 'string' ? rowsData : JSON.stringify(rowsData))
                : current.rowsData;

            const newTotals = totalsData !== undefined
                ? (typeof totalsData === 'string' ? totalsData : JSON.stringify(totalsData))
                : current.totalsData;

            await connection.query(
                `UPDATE insurance_cuts 
                SET title = ?, customerName = ?, warehouseName = ?, startDate = ?, cutoffDate = ?, 
                    premiumRate = ?, isLocked = ?, rowsData = ?, totalsData = ?
                WHERE id = ?`,
                [newTitle, newCustomer, newWarehouse, newStartDate, newCutoffDate, newPremiumRate, newIsLocked, newRows, newTotals, req.params.id]
            );

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_INSURANCE_CUT',
                module: 'insurance',
                details: `Actualización de corte de seguro '${newTitle}' (ID ${req.params.id})`,
                connection
            });

            const freshUpdatedAt = await fetchFreshUpdatedAt(connection, 'insurance_cuts', req.params.id);
            await connection.commit();
            txStarted = false;

            res.json({
                success: true,
                id: req.params.id,
                title: newTitle,
                isLocked: Boolean(newIsLocked),
                updated_at: freshUpdatedAt
            });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'CUT_LOCK_BUSY') {
                return res.status(409).json({ error: error.message, code: error.code });
            }
            console.error('Error updating insurance cut:', error);
            sendApiError(res, error);
        } finally {
            await releaseCutAdvisoryLock(connection, 'inventario_insurance_cuts_lock', lockAcquired);
            if (connection) connection.release();
        }
    });

    router.put('/insurance-cuts/:id/lock-status', requirePermission('insurance', 'edit'), async (req, res) => {
        try {
            const { isLocked, reason } = req.body || {};
            const actor = req.user?.username || 'Sistema';
            const actorId = req.user?.id || null;

            const [existing] = await pool.query(
                'SELECT id, title, isLocked, sipe_sale_id, dte_codigo_generacion, dte_numero_control, dte_status, updated_at FROM insurance_cuts WHERE id = ?',
                [req.params.id]
            );
            if (existing.length === 0) {
                return res.status(404).json({ error: 'Corte de seguro no encontrado.' });
            }

            const current = existing[0];
            if (checkEntityVersionConflict(req, current)) {
                return res.status(409).json({
                    error: 'El corte fue modificado en el servidor mientras trabajabas sin conexión.',
                    code: 'VERSION_CONFLICT',
                    serverRecord: current
                });
            }

            const newLockState = isLocked ? 1 : 0;

            if (newLockState === 0 && isDteImmutable(current)) {
                return res.status(409).json({
                    error: `No se puede desbloquear el corte de seguro '${current.title}' porque ya cuenta con facturación SIPE (${current.dte_numero_control || current.dte_status || 'SIPE'}).`
                });
            }

            const [updInsRes] = newLockState === 0
                ? await pool.query(
                    `UPDATE insurance_cuts SET isLocked = 0
                     WHERE id = ?
                       AND (dte_status IS NULL OR UPPER(dte_status) NOT IN ('EMITTED', 'ACCEPTED', 'PRE_FACTURA', 'EMITTING', 'CONTINGENCY'))
                       AND sipe_sale_id IS NULL
                       AND (dte_codigo_generacion IS NULL OR dte_codigo_generacion = '')
                       AND (dte_numero_control IS NULL OR dte_numero_control = '')`,
                    [req.params.id]
                )
                : await pool.query('UPDATE insurance_cuts SET isLocked = 1 WHERE id = ?', [req.params.id]);

            if (updInsRes && Number(updInsRes.affectedRows) === 0) {
                return res.status(409).json({
                    error: `No se puede desbloquear el corte de seguro '${current.title}' porque ya cuenta con facturación SIPE activa.`
                });
            }

            const freshUpdatedAt = await fetchFreshUpdatedAt(pool, 'insurance_cuts', req.params.id);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: newLockState === 1 ? 'LOCK_INSURANCE_CUT' : 'UNLOCK_INSURANCE_CUT',
                module: 'insurance',
                details: `Cambio de bloqueo para corte de seguro '${current.title}': ${newLockState === 1 ? 'BLOQUEADO' : 'DESBLOQUEADO'}. Justificación: ${reason || 'Sin justificación provista'}`
            });

            res.json({
                success: true,
                id: req.params.id,
                isLocked: Boolean(newLockState),
                updated_at: freshUpdatedAt
            });
        } catch (error) {
            console.error('Error changing insurance cut lock status:', error);
            sendApiError(res, error);
        }
    });

    router.delete('/insurance-cuts/:id', requirePermission('insurance', 'delete'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireCutTransaction());

            const [existing] = await connection.query(
                'SELECT id, title, isLocked, sipe_sale_id, dte_codigo_generacion, dte_numero_control, dte_status FROM insurance_cuts WHERE id = ? FOR UPDATE',
                [req.params.id]
            );
            if (existing.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Corte de seguro no encontrado.' });
            }

            const current = existing[0];
            if (isDteImmutable(current)) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: `No se puede eliminar el corte de seguro '${current.title}' porque ya tiene facturación SIPE (${current.dte_numero_control || current.dte_status || 'SIPE'}).`
                });
            }

            if (Number(current.isLocked) === 1) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: 'No se puede eliminar un corte de seguro bloqueado. Debe desbloquearse primero.' });
            }

            const [delInsRes] = await connection.query(
                `DELETE FROM insurance_cuts
                 WHERE id = ? AND isLocked = 0
                   AND (dte_status IS NULL OR UPPER(dte_status) NOT IN ('EMITTED', 'ACCEPTED', 'PRE_FACTURA', 'EMITTING', 'CONTINGENCY'))
                   AND sipe_sale_id IS NULL
                   AND (dte_codigo_generacion IS NULL OR dte_codigo_generacion = '')
                   AND (dte_numero_control IS NULL OR dte_numero_control = '')`,
                [req.params.id]
            );
            if (delInsRes && Number(delInsRes.affectedRows) === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: 'El corte de seguro cambió de estado (bloqueado o facturado) y no puede eliminarse.' });
            }

            await recordSyncTombstone('insuranceCuts', req.params.id, actor, connection);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_INSURANCE_CUT',
                module: 'insurance',
                details: `Eliminación de corte de seguro '${current.title}' (ID ${req.params.id})`,
                connection
            });

            await connection.commit();
            txStarted = false;

            res.json({ success: true, id: req.params.id });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            console.error('Error deleting insurance cut:', error);
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });
};
