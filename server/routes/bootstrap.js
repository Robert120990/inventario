import fs from 'node:fs';
import path from 'node:path';
import pool from '../db.js';
import { hasModulePermission } from '../middleware/auth.js';
import {
    DEFAULT_CONTRACT_RATES,
    TOMBSTONE_HORIZON_MS,
    formatDailyCutRow,
    formatSqlDateOnly,
    maybePruneSyncTables,
    safeJsonParse,
    sendApiError
} from '../utils/helpers.js';

const getElSalvadorCutoffDate = (days) => {
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/El_Salvador' });
    const [y, m, d] = todayStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() - days);
    return dt.toISOString().slice(0, 10);
};

const formatNotificationIsoDate = (rawVal) => {
    if (!rawVal) return null;
    if (rawVal instanceof Date) {
        return Number.isNaN(rawVal.getTime()) ? null : rawVal.toISOString();
    }
    const str = String(rawVal).trim();
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(str)) {
        const d = new Date(str);
        return Number.isNaN(d.getTime()) ? str : d.toISOString();
    }
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(str)) {
        const normalized = str.length === 16 ? `${str}:00` : str;
        const d = new Date(`${normalized.replace(' ', 'T')}Z`);
        return Number.isNaN(d.getTime()) ? str : d.toISOString();
    }
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? str : d.toISOString();
};

const getDbClockSnapshot = async () => {
    try {
        const [rows] = await pool.query(
            'SELECT UTC_TIMESTAMP(3) AS nowUtc, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) AS tzOffsetSec'
        );
        const row = rows?.[0];
        let nowDate = null;
        if (row?.nowUtc instanceof Date && !Number.isNaN(row.nowUtc.getTime())) {
            nowDate = row.nowUtc;
        } else if (typeof row?.nowUtc === 'string' && row.nowUtc.trim()) {
            const iso = row.nowUtc.includes('T') ? row.nowUtc : `${row.nowUtc.replace(' ', 'T')}Z`;
            const parsed = new Date(iso);
            if (!Number.isNaN(parsed.getTime())) {
                nowDate = parsed;
            }
        }
        const tzOffsetSec = Number.isFinite(Number(row?.tzOffsetSec)) ? Number(row.tzOffsetSec) : 0;
        if (nowDate) {
            return {
                syncCursor: nowDate.toISOString(),
                nowMs: nowDate.getTime(),
                tzOffsetMs: tzOffsetSec * 1000
            };
        }
    } catch {
        // Fallback al reloj del proceso si el mock de pruebas no soporta UTC_TIMESTAMP
    }
    const fallback = new Date();
    return {
        syncCursor: fallback.toISOString(),
        nowMs: fallback.getTime(),
        tzOffsetMs: 0
    };
};

export const registerBootstrapRoutes = (router) => {
    // Diagnostics (Sanitizado sin exposición de conteos ni errores de SQL en endpoints públicos)
    router.get('/health', async (req, res) => {
        let dbStatus = 'checking...';
        try {
            await pool.query('SELECT 1');
            dbStatus = 'connected';
        } catch {
            dbStatus = 'disconnected';
        }
        res.json({
            status: 'ok',
            db: dbStatus,
            time: new Date().toISOString()
        });
    });

    // Server Version Information (Always un-cached)
    router.get('/version', (req, res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        try {
            const vPath = path.resolve(process.cwd(), 'src', 'config', 'version.json');
            if (fs.existsSync(vPath)) {
                const vData = JSON.parse(fs.readFileSync(vPath, 'utf8'));
                return res.json(vData);
            }
        } catch {
            // Ignorar error al leer versión estática
        }
        res.json({ version: '1.3.98', displayVersion: 'v1.3.98', build: 98, commit: 'local' });
    });

    // Endpoint unificado de arranque (/api/bootstrap) para consolidar consultas iniciales en paralelo
    router.get('/bootstrap', async (req, res) => {
        try {
            const { syncCursor } = await getDbClockSnapshot();
            const rawDays = parseInt(req.query?.movementDays, 10);
            const movementDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : null;
            const currentUserId = req.user?.id ?? -1;

            const canView = (mod) =>
                req.user?.role === 'admin' ||
                hasModulePermission(req.user?.permissions, mod, 'view');

            const canViewContractRates =
                canView('movements') ||
                canView('summary') ||
                canView('summary2') ||
                canView('insurance') ||
                canView('settings');

            const safeSelfUser = req.user
                ? [{
                    id: req.user.id,
                    username: req.user.username,
                    email: req.user.email || null,
                    role: req.user.role,
                    role_id: req.user.role_id ?? null,
                    roleName: req.user.roleName || (req.user.role === 'admin' ? 'Administrador' : 'Usuario'),
                    isActive: req.user.isActive ?? 1,
                    permissions: req.user.permissions || null
                }]
                : [];

            const [
                products,
                movements,
                categories,
                docTypes,
                settingsRow,
                contractRates,
                versions,
                notifications,
                dailyCuts,
                insuranceCuts,
                users,
                roles,
                recentFailedLogins
            ] = await Promise.all([
                (canView('products') || canView('movements') || canView('summary') || canView('summary2') || canView('insurance') || canView('inventory-count') || canView('dashboard'))
                    ? pool.query('SELECT * FROM products ORDER BY created_at DESC').then(([rows]) => rows)
                    : Promise.resolve([]),
                (canView('movements') || canView('summary') || canView('summary2') || canView('insurance') || canView('dashboard'))
                    ? (async () => {
                        const cutoffDate = movementDays ? getElSalvadorCutoffDate(movementDays) : null;
                        const movQuery = cutoffDate
                            ? "SELECT id, type, equipment, carrier, seal, refType, refNumber, DATE_FORMAT(date, '%Y-%m-%d') as date, timeStart, timeEnd, auditUser, created_at, updated_at FROM movements WHERE date >= ? ORDER BY date DESC, created_at DESC"
                            : "SELECT id, type, equipment, carrier, seal, refType, refNumber, DATE_FORMAT(date, '%Y-%m-%d') as date, timeStart, timeEnd, auditUser, created_at, updated_at FROM movements WHERE 1=1 ORDER BY date DESC, created_at DESC";
                        const movParams = cutoffDate ? [cutoffDate] : [];
                        const [rows] = await pool.query(movQuery, movParams);
                        if (rows.length === 0) return [];
                        const movIds = rows.map(m => m.id);
                        const fetchChunked = async (tbl) => {
                            if (movIds.length <= 500) {
                                const [r] = await pool.query(`SELECT * FROM ${tbl} WHERE movementId IN (?)`, [movIds]);
                                return r;
                            }
                            const acc = [];
                            for (let i = 0; i < movIds.length; i += 500) {
                                const [r] = await pool.query(`SELECT * FROM ${tbl} WHERE movementId IN (?)`, [movIds.slice(i, i + 500)]);
                                acc.push(...r);
                            }
                            return acc;
                        };
                        const [allItems, allServices] = await Promise.all([
                            fetchChunked('movement_items'),
                            fetchChunked('services')
                        ]);
                        const itemsMap = allItems.reduce((acc, item) => {
                            if (!acc[item.movementId]) acc[item.movementId] = [];
                            acc[item.movementId].push(item);
                            return acc;
                        }, {});
                        const servicesMap = allServices.reduce((acc, s) => {
                            if (!acc[s.movementId]) acc[s.movementId] = [];
                            acc[s.movementId].push(s);
                            return acc;
                        }, {});
                        return rows.map(mov => ({
                            ...mov,
                            items: itemsMap[mov.id] || [],
                            services: servicesMap[mov.id] || []
                        }));
                    })()
                    : Promise.resolve([]),
                pool.query('SELECT * FROM categories').then(([rows]) => rows),
                pool.query('SELECT * FROM document_types').then(([rows]) => rows),
                pool.query('SELECT * FROM settings WHERE id = 1').then(([rows]) => rows[0] || null),
                canViewContractRates
                    ? (async () => {
                        const [rows] = await pool.query(
                            "SELECT config_value, updated_by, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') as updated_at FROM system_config WHERE config_key = 'contract_rates' LIMIT 1"
                        );
                        const stored = (rows.length > 0 && rows[0].config_value)
                            ? (safeJsonParse(rows[0].config_value, {}) || {})
                            : {};
                        return {
                            ...DEFAULT_CONTRACT_RATES,
                            ...stored,
                            temperatureRates: {
                                ...DEFAULT_CONTRACT_RATES.temperatureRates,
                                ...(stored.temperatureRates || {})
                            },
                            extraServicePresets: Array.isArray(stored.extraServicePresets) && stored.extraServicePresets.length > 0
                                ? stored.extraServicePresets
                                : DEFAULT_CONTRACT_RATES.extraServicePresets,
                            updatedBy: rows[0]?.updated_by || 'Sistema',
                            updatedAt: rows[0]?.updated_at || null
                        };
                    })()
                    : Promise.resolve({}),
                pool.query(
                    "SELECT id, version, description, changes, author, DATE_FORMAT(created_at, '%Y-%m-%d') as date, DATE_FORMAT(created_at, '%H:%i') as time FROM versions ORDER BY created_at DESC, id DESC"
                ).then(([rows]) => rows.map(v => {
                    const parsedChanges = v.changes ? safeJsonParse(v.changes, [v.changes]) : [];
                    return { ...v, changes: Array.isArray(parsedChanges) ? parsedChanges : [parsedChanges] };
                })),
                (async () => {
                    let rows;
                    try {
                        [rows] = await pool.query(
                            `SELECT n.id, n.userId, n.title, n.message, n.type,
                                    CASE
                                        WHEN n.userId IS NULL THEN IF(nr.notification_id IS NOT NULL, 1, 0)
                                        ELSE IF(n.isRead = 1 OR nr.notification_id IS NOT NULL, 1, 0)
                                    END as isRead,
                                    n.created_at
                             FROM notifications n
                             LEFT JOIN notification_reads nr
                                    ON nr.notification_id = n.id AND nr.user_id = ?
                             WHERE (n.userId IS NULL OR n.userId = ?)
                             ORDER BY n.created_at DESC LIMIT 50`,
                            [currentUserId, currentUserId]
                        );
                    } catch {
                        [rows] = await pool.query(
                            'SELECT * FROM notifications WHERE (userId IS NULL OR userId = ?) ORDER BY created_at DESC LIMIT 50',
                            [currentUserId]
                        );
                    }
                    return (rows || []).map(n => ({
                        ...n,
                        isRead: Number(n.isRead) ? 1 : 0,
                        date: formatNotificationIsoDate(n.created_at || n.date)
                    }));
                })(),
                canView('summary2')
                    ? pool.query('SELECT * FROM daily_cuts ORDER BY endDate DESC, startDate DESC, created_at DESC').then(([rows]) =>
                        rows.map((r, idx) => formatDailyCutRow(r, idx, idx >= 3))
                    )
                    : Promise.resolve([]),
                canView('insurance')
                    ? pool.query('SELECT * FROM insurance_cuts ORDER BY cutoffDate DESC, created_at DESC').then(([rows]) =>
                        rows.map((r) => {
                            const totals = safeJsonParse(r.totalsData, {}) || {};
                            const rowsData = safeJsonParse(r.rowsData, []) || [];
                            const { dte_payload: _omitDtePayload, ...insBase } = r;
                            return {
                                ...insBase,
                                startDate: formatSqlDateOnly(r.startDate),
                                cutoffDate: formatSqlDateOnly(r.cutoffDate) || '',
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
                        })
                    ).catch(() => [])
                    : Promise.resolve([]),
                canView('security-users')
                    ? pool.query(`
                        SELECT u.id, u.username, u.email, u.role, u.role_id, u.isActive, u.permissions, u.last_login, u.created_at,
                               r.name as roleName, r.permissions as rolePermissions,
                               (SELECT uea.email FROM user_email_accounts uea WHERE uea.userId = u.id ORDER BY uea.updated_at DESC LIMIT 1) as accountEmail
                        FROM users u
                        LEFT JOIN roles r ON u.role_id = r.id
                        ORDER BY u.id ASC
                    `).then(([rows]) => rows.map(u => {
                        const perms = u.permissions
                            ? safeJsonParse(u.permissions, null)
                            : (u.rolePermissions ? safeJsonParse(u.rolePermissions, null) : null);
                        const resolvedEmail = (u.email || u.accountEmail || '').trim().toLowerCase() || null;
                        return {
                            id: u.id,
                            username: u.username,
                            email: resolvedEmail,
                            hasEmailConfigured: Boolean(u.accountEmail),
                            role: u.role,
                            role_id: u.role_id,
                            roleName: u.roleName || (u.role === 'admin' ? 'Administrador' : 'Usuario'),
                            isActive: u.isActive,
                            permissions: perms,
                            last_login: u.last_login,
                            created_at: u.created_at
                        };
                    }))
                    : Promise.resolve(safeSelfUser),
                canView('security-roles')
                    ? pool.query('SELECT * FROM roles ORDER BY id ASC').then(([rows]) => rows.map(r => ({
                        ...r,
                        permissions: safeJsonParse(r.permissions, {}) || {}
                    })))
                    : Promise.resolve([]),
                canView('security-logs')
                    ? pool.query(
                        "SELECT COUNT(*) as total FROM system_logs WHERE action = 'LOGIN_FAILED' AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)"
                    ).then(([rows]) => Number(rows?.[0]?.total || 0)).catch(() => 0)
                    : Promise.resolve(0)
            ]);

            res.json({
                success: true,
                syncCursor,
                movementsWindowDays: movementDays,
                products,
                movements,
                config: { categories, docTypes },
                settings: settingsRow || {},
                contractRates,
                versions,
                notifications,
                dailyCuts,
                insuranceCuts,
                users,
                roles,
                recentFailedLogins
            });
        } catch (error) {
            sendApiError(res, error, 'Error al cargar datos iniciales (bootstrap)');
        }
    });

    // Endpoint de sincronización incremental multi-dispositivo (/api/sync/changes?since=...)
    router.get('/sync/changes', async (req, res) => {
        try {
            void maybePruneSyncTables();
            const { syncCursor, nowMs, tzOffsetMs } = await getDbClockSnapshot();
            const sinceRaw = req.query?.since;
            const currentUserId = req.user?.id ?? -1;

            if (sinceRaw) {
                const sinceDate = new Date(sinceRaw);
                if (!Number.isNaN(sinceDate.getTime())) {
                    if (nowMs - sinceDate.getTime() > TOMBSTONE_HORIZON_MS) {
                        return res.json({
                            success: true,
                            hasChanges: true,
                            requiresFullBootstrap: true,
                            syncCursor
                        });
                    }

                    // Si hubo una restauración de respaldo después del cursor del cliente, exigir bootstrap completo
                    try {
                        const [restoreRows] = await pool.query(
                            "SELECT config_value, updated_at FROM system_config WHERE config_key = 'last_restore_at' LIMIT 1"
                        );
                        if (restoreRows && restoreRows.length > 0) {
                            const val = safeJsonParse(restoreRows[0].config_value, null);
                            const restoreIso = (val && typeof val === 'object')
                                ? (val.restoredAt || restoreRows[0].updated_at)
                                : (val || restoreRows[0].updated_at);
                            const restoreDate = restoreIso ? new Date(restoreIso) : null;
                            if (restoreDate && !Number.isNaN(restoreDate.getTime()) && sinceDate.getTime() < restoreDate.getTime()) {
                                return res.json({
                                    success: true,
                                    hasChanges: true,
                                    requiresFullBootstrap: true,
                                    syncCursor
                                });
                            }
                        }
                    } catch {
                        // Continuar si system_config no está disponible en mocks
                    }
                }
            }

            const sinceTime = sinceRaw ? new Date(sinceRaw) : new Date(nowMs - 60000);
            const baseSinceMs = Number.isNaN(sinceTime.getTime()) ? (nowMs - 60000) : sinceTime.getTime();
            const safeSinceSql = new Date(baseSinceMs - 1000 + tzOffsetMs).toISOString().slice(0, 19).replace('T', ' ');

            const canView = (mod) =>
                req.user?.role === 'admin' ||
                hasModulePermission(req.user?.permissions, mod, 'view');

            const canViewProducts =
                canView('products') ||
                canView('movements') ||
                canView('summary') ||
                canView('summary2') ||
                canView('insurance') ||
                canView('inventory-count') ||
                canView('dashboard');
            const canViewMovements =
                canView('movements') ||
                canView('summary') ||
                canView('summary2') ||
                canView('insurance') ||
                canView('dashboard');
            const canViewDailyCuts = canView('summary2');
            const canViewInsuranceCuts = canView('insurance');
            const canViewContractRates =
                canView('movements') ||
                canView('summary') ||
                canView('summary2') ||
                canView('insurance') ||
                canView('settings');

            const [
                products,
                movements,
                dailyCuts,
                insuranceCuts,
                notifications,
                contractRates,
                tombstones
            ] = await Promise.all([
                canViewProducts
                    ? pool.query(
                        'SELECT * FROM products WHERE updated_at >= ? OR created_at >= ? ORDER BY updated_at DESC',
                        [safeSinceSql, safeSinceSql]
                    ).then(([rows]) => rows)
                    : Promise.resolve([]),
                canViewMovements
                    ? (async () => {
                        const [rows] = await pool.query(
                            "SELECT id, type, equipment, carrier, seal, refType, refNumber, DATE_FORMAT(date, '%Y-%m-%d') as date, timeStart, timeEnd, auditUser, created_at, updated_at FROM movements WHERE updated_at >= ? OR created_at >= ? ORDER BY date DESC, created_at DESC",
                            [safeSinceSql, safeSinceSql]
                        );
                        if (rows.length === 0) return [];
                        const movIds = rows.map(m => m.id);
                        const fetchChunked = async (tbl) => {
                            if (movIds.length <= 500) {
                                const [r] = await pool.query(`SELECT * FROM ${tbl} WHERE movementId IN (?)`, [movIds]);
                                return r;
                            }
                            const acc = [];
                            for (let i = 0; i < movIds.length; i += 500) {
                                const [r] = await pool.query(`SELECT * FROM ${tbl} WHERE movementId IN (?)`, [movIds.slice(i, i + 500)]);
                                acc.push(...r);
                            }
                            return acc;
                        };
                        const [allItems, allServices] = await Promise.all([
                            fetchChunked('movement_items'),
                            fetchChunked('services')
                        ]);
                        const itemsMap = allItems.reduce((acc, item) => {
                            if (!acc[item.movementId]) acc[item.movementId] = [];
                            acc[item.movementId].push(item);
                            return acc;
                        }, {});
                        const servicesMap = allServices.reduce((acc, s) => {
                            if (!acc[s.movementId]) acc[s.movementId] = [];
                            acc[s.movementId].push(s);
                            return acc;
                        }, {});
                        return rows.map(mov => ({
                            ...mov,
                            items: itemsMap[mov.id] || [],
                            services: servicesMap[mov.id] || []
                        }));
                    })()
                    : Promise.resolve([]),
                canViewDailyCuts
                    ? pool.query(
                        'SELECT * FROM daily_cuts WHERE updated_at >= ? OR created_at >= ? ORDER BY endDate DESC, startDate DESC, created_at DESC',
                        [safeSinceSql, safeSinceSql]
                    ).then(([rows]) => rows.map((r, idx) => {
                        const formatted = formatDailyCutRow(r, idx, false);
                        delete formatted.dte_payload;
                        return formatted;
                    }))
                    : Promise.resolve([]),
                canViewInsuranceCuts
                    ? pool.query(
                        'SELECT * FROM insurance_cuts WHERE updated_at >= ? OR created_at >= ? ORDER BY cutoffDate DESC, created_at DESC',
                        [safeSinceSql, safeSinceSql]
                    ).then(([rows]) => rows.map(r => {
                        const totals = safeJsonParse(r.totalsData, {}) || {};
                        const rowsData = safeJsonParse(r.rowsData, []) || [];
                        const cleanStart = formatSqlDateOnly(r.startDate);
                        const cleanCutoff = formatSqlDateOnly(r.cutoffDate) || '';
                        const { dte_payload: _omitDtePayload, ...insBase } = r;
                        return {
                            ...insBase,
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
                    }))
                    : Promise.resolve([]),
                (async () => {
                    let rows;
                    try {
                        [rows] = await pool.query(
                            `SELECT n.id, n.userId, n.title, n.message, n.type,
                                    CASE
                                        WHEN n.userId IS NULL THEN IF(nr.notification_id IS NOT NULL, 1, 0)
                                        ELSE IF(n.isRead = 1 OR nr.notification_id IS NOT NULL, 1, 0)
                                    END as isRead,
                                    n.created_at
                             FROM notifications n
                             LEFT JOIN notification_reads nr
                                    ON nr.notification_id = n.id AND nr.user_id = ?
                             WHERE (n.created_at >= ? OR nr.read_at >= ?)
                               AND (n.userId IS NULL OR n.userId = ?)
                             ORDER BY n.created_at DESC LIMIT 50`,
                            [currentUserId, safeSinceSql, safeSinceSql, currentUserId]
                        );
                    } catch {
                        [rows] = await pool.query(
                            'SELECT * FROM notifications WHERE created_at >= ? AND (userId IS NULL OR userId = ?) ORDER BY created_at DESC LIMIT 50',
                            [safeSinceSql, currentUserId]
                        );
                    }
                    return (rows || []).map(n => ({
                        ...n,
                        isRead: Number(n.isRead) ? 1 : 0,
                        date: formatNotificationIsoDate(n.created_at || n.date)
                    }));
                })(),
                canViewContractRates
                    ? (async () => {
                        const [rows] = await pool.query(
                            "SELECT config_value, updated_by, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') as updated_at FROM system_config WHERE config_key = 'contract_rates' AND updated_at >= ? LIMIT 1",
                            [safeSinceSql]
                        );
                        if (rows.length === 0) return null;
                        const stored = rows[0].config_value ? (safeJsonParse(rows[0].config_value, {}) || {}) : {};
                        return {
                            ...DEFAULT_CONTRACT_RATES,
                            ...stored,
                            temperatureRates: {
                                ...DEFAULT_CONTRACT_RATES.temperatureRates,
                                ...(stored.temperatureRates || {})
                            },
                            extraServicePresets: Array.isArray(stored.extraServicePresets) && stored.extraServicePresets.length > 0
                                ? stored.extraServicePresets
                                : DEFAULT_CONTRACT_RATES.extraServicePresets,
                            updatedBy: rows[0]?.updated_by || 'Sistema',
                            updatedAt: rows[0]?.updated_at || null
                        };
                    })()
                    : Promise.resolve(null),
                pool.query(
                    'SELECT entity_type, entity_id, deleted_at FROM sync_tombstones WHERE deleted_at >= ?',
                    [safeSinceSql]
                ).then(([rows]) => rows).catch(() => [])
            ]);

            const allowedTombstoneTypes = {
                products: canViewProducts,
                movements: canViewMovements,
                dailyCuts: canViewDailyCuts,
                insuranceCuts: canViewInsuranceCuts
            };
            const deletions = { products: [], movements: [], dailyCuts: [], insuranceCuts: [] };
            let visibleTombstoneCount = 0;
            for (const t of tombstones) {
                if (t && t.entity_type && allowedTombstoneTypes[t.entity_type] && deletions[t.entity_type]) {
                    deletions[t.entity_type].push(t.entity_id);
                    visibleTombstoneCount++;
                }
            }

            const hasChanges =
                products.length > 0 ||
                movements.length > 0 ||
                dailyCuts.length > 0 ||
                insuranceCuts.length > 0 ||
                notifications.length > 0 ||
                Boolean(contractRates) ||
                visibleTombstoneCount > 0;

            res.json({
                success: true,
                syncCursor,
                since: sinceRaw || null,
                hasChanges,
                changes: {
                    products,
                    movements,
                    dailyCuts,
                    insuranceCuts,
                    notifications,
                    contractRates
                },
                deletions
            });
        } catch (error) {
            sendApiError(res, error, 'Error al consultar cambios incrementales');
        }
    });
};
