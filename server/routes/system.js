import pool from '../db.js';
import { requirePermission, requireAdmin } from '../middleware/permissions.js';
import { acquireTransaction, formatSqlDateOnly, isPoolQueryMockedOnly, isValidSettingsLogo, logSystemEvent, safeJsonParse, sendApiError } from '../utils/helpers.js';
import { normalizeEmailGlobalSettings, validateMailHost } from '../services/emailService.js';

const toJsonString = (val, fallback) => {
    if (val === undefined || val === null) {
        return fallback === null ? null : JSON.stringify(fallback);
    }
    return typeof val === 'string' ? val : JSON.stringify(val);
};

export const formatSqlDateTime = (val) => {
    if (!val) return null;
    if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 19).replace('T', ' ');
    }
    const str = String(val).trim();
    if (!str) return null;
    // Fecha/hora SQL naive (sin sufijo Z ni offset ±HH:MM): interpretar en UTC sin desfase local
    const naiveMatch = str.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?$/);
    if (naiveMatch) {
        const check = new Date(`${naiveMatch[1]}T${naiveMatch[2]}Z`);
        return Number.isNaN(check.getTime()) ? null : `${naiveMatch[1]} ${naiveMatch[2]}`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
        const check = new Date(`${str}T00:00:00Z`);
        return Number.isNaN(check.getTime()) ? null : `${str} 00:00:00`;
    }
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
        return d.toISOString().slice(0, 19).replace('T', ' ');
    }
    return null;
};

const batchInsert = async (connection, tableName, columns, rows, { batchSize = 200, suffix = '' } = {}) => {
    if (!Array.isArray(rows) || rows.length === 0) return;
    const colList = columns.join(', ');
    const singlePlaceholder = `(${columns.map(() => '?').join(', ')})`;

    for (let i = 0; i < rows.length; i += batchSize) {
        const chunk = rows.slice(i, i + batchSize);
        const placeholders = chunk.map(() => singlePlaceholder).join(', ');
        const flatParams = [];
        for (const row of chunk) {
            for (const val of row) {
                flatParams.push(val);
            }
        }
        const sql = `INSERT INTO ${tableName} (${colList}) VALUES ${placeholders}${suffix ? ` ${suffix}` : ''}`;
        await connection.query(sql, flatParams);
    }
};

export const registerSystemRoutes = (router) => {
    router.get('/system/database-stats', requirePermission('settings', 'view'), async (req, res) => {
        try {
            const [[prodCount]] = await pool.query('SELECT COUNT(*) as total FROM products');
            const [[movCount]] = await pool.query('SELECT COUNT(*) as total FROM movements');
            const [[itemCount]] = await pool.query('SELECT COUNT(*) as total FROM movement_items');
            const [[adjCount]] = await pool.query('SELECT COUNT(*) as total FROM inventory_adjustments');
            const [[catCount]] = await pool.query('SELECT COUNT(*) as total FROM categories');
            const [[logCount]] = await pool.query('SELECT COUNT(*) as total FROM system_logs');
            const [[usrCount]] = await pool.query('SELECT COUNT(*) as total FROM users');

            const counts = {
                products: Number(prodCount?.total || 0),
                movements: Number(movCount?.total || 0),
                movement_items: Number(itemCount?.total || 0),
                adjustments: Number(adjCount?.total || 0),
                categories: Number(catCount?.total || 0),
                logs: Number(logCount?.total || 0),
                system_logs: Number(logCount?.total || 0),
                users: Number(usrCount?.total || 0)
            };

            res.json({
                ...counts,
                tables: counts
            });
        } catch (error) {
            sendApiError(res, error, 'Error al consultar estadísticas de base de datos');
        }
    });

    router.get('/system/backup', requireAdmin, async (req, res) => {
        const actor = req.user?.username || 'admin';
        const actorId = req.user?.id || null;
        let connection;
        let snapshotActive = false;
        try {
            if (isPoolQueryMockedOnly()) {
                connection = { query: (...args) => pool.query(...args), release: () => {} };
            } else {
                connection = await pool.getConnection();
                await connection.query('SET TRANSACTION READ ONLY');
                await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
                snapshotActive = true;
            }

            const [categories] = await connection.query('SELECT * FROM categories ORDER BY id ASC');
            const [document_types] = await connection.query('SELECT * FROM document_types ORDER BY id ASC');
            const [products] = await connection.query('SELECT * FROM products ORDER BY sku ASC');
            const [movements] = await connection.query('SELECT * FROM movements ORDER BY date ASC, created_at ASC');
            const [movement_items] = await connection.query('SELECT * FROM movement_items ORDER BY id ASC');
            const [services] = await connection.query('SELECT * FROM services ORDER BY id ASC');
            const [inventory_adjustments] = await connection.query('SELECT * FROM inventory_adjustments ORDER BY created_at ASC');
            const [daily_cuts] = await connection.query('SELECT * FROM daily_cuts ORDER BY startDate ASC');
            const [insurance_cuts] = await connection.query('SELECT * FROM insurance_cuts ORDER BY cutoffDate ASC');
            const [settings] = await connection.query('SELECT * FROM settings WHERE id = 1');
            const [system_config] = await connection.query('SELECT * FROM system_config ORDER BY config_key ASC');

            if (snapshotActive) {
                await connection.query('COMMIT');
                snapshotActive = false;
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'EXPORT_BACKUP',
                module: 'settings',
                details: `Descarga de respaldo completo de base de datos (${products.length} productos, ${movements.length} movimientos)`
            });

            const nowIso = new Date().toISOString();
            const metaObj = {
                version: '1.0',
                exportDate: nowIso,
                exportedAt: nowIso,
                exportedBy: actor,
                database: process.env.DB_NAME || 'db_web_inventory',
                tableCounts: {
                    products: products.length,
                    movements: movements.length,
                    movement_items: movement_items.length,
                    services: services.length,
                    inventory_adjustments: inventory_adjustments.length,
                    daily_cuts: daily_cuts.length,
                    insurance_cuts: insurance_cuts.length,
                    settings: settings.length,
                    system_config: system_config.length
                }
            };
            const tablesObj = {
                categories,
                document_types,
                products,
                movements,
                movement_items,
                services,
                inventory_adjustments,
                daily_cuts,
                insurance_cuts,
                settings,
                system_config
            };

            res.json({
                meta: metaObj,
                metadata: metaObj,
                data: tablesObj,
                tables: tablesObj
            });
        } catch (error) {
            if (connection && snapshotActive) {
                try { await connection.query('ROLLBACK'); } catch {}
            }
            sendApiError(res, error, 'Error al generar el respaldo del sistema');
        } finally {
            if (connection) connection.release();
        }
    });

    router.post('/system/restore', requireAdmin, async (req, res) => {
        const actor = req.user?.username || 'admin';
        const actorId = req.user?.id || null;
        const payload = req.body?.backup || req.body || {};
        const metadata = payload.meta || payload.metadata || {};
        const tables = payload.data || payload.tables;

        if (!tables || !Array.isArray(tables.products)) {
            return res.status(400).json({ error: 'El archivo de respaldo no tiene una estructura válida.' });
        }

        if (Array.isArray(tables.settings)) {
            for (const st of tables.settings) {
                if (!isValidSettingsLogo(st?.logo)) {
                    return res.status(400).json({
                        error: 'El archivo de respaldo contiene un logotipo con formato inválido. Solo se permiten imágenes PNG, JPEG o WEBP en Base64.'
                    });
                }
            }
        }

        // Sanitizar y validar system_config (especialmente email_global_settings contra XSS y SSRF) antes de abrir transacción
        let sanitizedSystemConfig = null;
        if (Array.isArray(tables.system_config)) {
            sanitizedSystemConfig = [];
            for (const sc of tables.system_config) {
                if (!sc?.config_key) continue;
                if (sc.config_key === 'email_global_settings') {
                    const parsed = safeJsonParse(sc.config_value, {});
                    const normalized = normalizeEmailGlobalSettings(parsed && typeof parsed === 'object' ? parsed : {});
                    if (normalized.defaultImapHost) {
                        const imapCheck = validateMailHost(normalized.defaultImapHost);
                        if (!imapCheck.valid) {
                            return res.status(400).json({
                                error: `Servidor IMAP inválido en email_global_settings del respaldo: ${imapCheck.error}`
                            });
                        }
                    }
                    if (normalized.defaultSmtpHost) {
                        const smtpCheck = validateMailHost(normalized.defaultSmtpHost);
                        if (!smtpCheck.valid) {
                            return res.status(400).json({
                                error: `Servidor SMTP inválido en email_global_settings del respaldo: ${smtpCheck.error}`
                            });
                        }
                    }
                    sanitizedSystemConfig.push({
                        config_key: sc.config_key,
                        config_value: normalized,
                        updated_by: sc.updated_by || actor
                    });
                } else {
                    sanitizedSystemConfig.push({
                        config_key: sc.config_key,
                        config_value: sc.config_value,
                        updated_by: sc.updated_by || actor
                    });
                }
            }
        }

        let connection;
        let txStarted = false;
        let fkChecksRestored = true;
        try {
            ({ connection, txStarted } = await acquireTransaction());
            await connection.query('SET FOREIGN_KEY_CHECKS = 0');
            fkChecksRestored = false;

            if (Array.isArray(tables.categories)) {
                await connection.query('DELETE FROM categories');
                await batchInsert(
                    connection,
                    'categories',
                    ['id', 'name', 'unit_type'],
                    tables.categories.map(c => [c.id, c.name, c.unit_type || 'units'])
                );
            }

            if (Array.isArray(tables.document_types)) {
                await connection.query('DELETE FROM document_types');
                await batchInsert(
                    connection,
                    'document_types',
                    ['id', 'name'],
                    tables.document_types.map(d => [d.id, d.name])
                );
            }

            await connection.query('DELETE FROM services');
            await connection.query('DELETE FROM movement_items');
            await connection.query('DELETE FROM movements');
            await connection.query('DELETE FROM inventory_adjustments');
            await connection.query('DELETE FROM products');

            await batchInsert(
                connection,
                'products',
                ['id', 'sku', 'description', 'category', 'price', 'stockUnits', 'stockPounds', 'stockBaskets', 'created_at'],
                tables.products.map(p => [
                    p.id, p.sku, p.description || '', p.category || '', p.price || 0,
                    p.stockUnits || 0, p.stockPounds || 0, p.stockBaskets || 0,
                    formatSqlDateTime(p.created_at) || formatSqlDateTime(new Date())
                ])
            );

            if (Array.isArray(tables.movements) && tables.movements.length > 0) {
                await batchInsert(
                    connection,
                    'movements',
                    ['id', 'type', 'equipment', 'carrier', 'seal', 'refType', 'refNumber', 'date', 'timeStart', 'timeEnd', 'auditUser', 'created_at'],
                    tables.movements.map(m => [
                        m.id,
                        m.type,
                        m.equipment || '',
                        m.carrier || '',
                        m.seal || '',
                        m.refType || '',
                        m.refNumber || '',
                        formatSqlDateOnly(m.date),
                        m.timeStart || null,
                        m.timeEnd || null,
                        m.auditUser || actor,
                        formatSqlDateTime(m.created_at) || formatSqlDateTime(new Date())
                    ])
                );
            }

            if (Array.isArray(tables.movement_items) && tables.movement_items.length > 0) {
                await batchInsert(
                    connection,
                    'movement_items',
                    ['movementId', 'productId', 'temperature', 'qtyUnits', 'qtyPounds', 'qtyBaskets'],
                    tables.movement_items.map(mi => [
                        mi.movementId,
                        mi.productId,
                        mi.temperature ?? null,
                        mi.qtyUnits || 0,
                        mi.qtyPounds || 0,
                        mi.qtyBaskets || 0
                    ])
                );
            }

            if (Array.isArray(tables.services) && tables.services.length > 0) {
                await batchInsert(
                    connection,
                    'services',
                    ['movementId', 'description', 'quantity', 'unitPrice', 'value'],
                    tables.services.map(s => [
                        s.movementId,
                        s.description || '',
                        s.quantity ?? 1,
                        s.unitPrice ?? (s.value || 0),
                        s.value || 0
                    ])
                );
            }

            if (Array.isArray(tables.inventory_adjustments) && tables.inventory_adjustments.length > 0) {
                await batchInsert(
                    connection,
                    'inventory_adjustments',
                    ['id', 'productId', 'previousUnits', 'previousPounds', 'previousBaskets', 'countedUnits', 'countedPounds', 'countedBaskets', 'reason', 'auditUser', 'created_at'],
                    tables.inventory_adjustments.map(ia => [
                        ia.id,
                        ia.productId,
                        ia.previousUnits || 0,
                        ia.previousPounds || 0,
                        ia.previousBaskets || 0,
                        ia.countedUnits || 0,
                        ia.countedPounds || 0,
                        ia.countedBaskets || 0,
                        ia.reason || 'Restauración de respaldo',
                        ia.auditUser || actor,
                        formatSqlDateTime(ia.created_at) || formatSqlDateTime(new Date())
                    ])
                );
            }

            if (Array.isArray(tables.daily_cuts)) {
                await connection.query('DELETE FROM daily_cuts');
                await batchInsert(
                    connection,
                    'daily_cuts',
                    [
                        'id', 'title', 'clientName', 'startDate', 'endDate', 'status', 'isLocked',
                        'congeladosData', 'preparadosData', 'servicesData', 'totalsData', 'created_by',
                        'created_at',
                        'sipe_sale_id', 'dte_codigo_generacion', 'dte_numero_control',
                        'dte_sello_recepcion', 'dte_status', 'dte_emitted_at', 'dte_payload'
                    ],
                    tables.daily_cuts.map(dc => {
                        const startD = formatSqlDateOnly(dc.startDate);
                        const endD = formatSqlDateOnly(dc.endDate);
                        return [
                            dc.id,
                            dc.title || `Corte ${startD || ''} al ${endD || ''}`,
                            dc.clientName || 'Avícola Salvadoreña S.A. DE C.V.',
                            startD,
                            endD,
                            dc.status || 'closed',
                            dc.isLocked !== undefined ? (dc.isLocked ? 1 : 0) : 1,
                            toJsonString(dc.congeladosData, []),
                            toJsonString(dc.preparadosData, []),
                            toJsonString(dc.servicesData, []),
                            toJsonString(dc.totalsData ?? dc.totals, {}),
                            dc.created_by || actor,
                            formatSqlDateTime(dc.created_at) || formatSqlDateTime(new Date()),
                            dc.sipe_sale_id ?? dc.sipeSaleId ?? null,
                            dc.dte_codigo_generacion ?? dc.dteCodigoGeneracion ?? null,
                            dc.dte_numero_control ?? dc.dteNumeroControl ?? null,
                            dc.dte_sello_recepcion ?? dc.dteSelloRecepcion ?? null,
                            dc.dte_status ?? dc.dteStatus ?? 'UNBILLED',
                            formatSqlDateTime(dc.dte_emitted_at ?? dc.dteEmittedAt),
                            toJsonString(dc.dte_payload ?? dc.dtePayload ?? null, null)
                        ];
                    }),
                    { batchSize: 50 }
                );
            }

            if (Array.isArray(tables.insurance_cuts)) {
                await connection.query('DELETE FROM insurance_cuts');
                await batchInsert(
                    connection,
                    'insurance_cuts',
                    [
                        'id', 'title', 'customerName', 'warehouseName', 'startDate', 'cutoffDate',
                        'premiumRate', 'isLocked', 'rowsData', 'totalsData', 'created_by',
                        'created_at',
                        'sipe_sale_id', 'dte_codigo_generacion', 'dte_numero_control',
                        'dte_sello_recepcion', 'dte_status', 'dte_emitted_at', 'dte_payload'
                    ],
                    tables.insurance_cuts.map(ic => {
                        const startD = formatSqlDateOnly(ic.startDate);
                        const cutoffD = formatSqlDateOnly(ic.cutoffDate);
                        return [
                            ic.id,
                            ic.title || `Corte de Seguro al ${cutoffD || ''}`,
                            ic.customerName || 'AVICOLA SALVADOREÑA S.A. DE C.V.',
                            ic.warehouseName || 'ALMACENADORA LIL',
                            startD,
                            cutoffD,
                            ic.premiumRate ?? 0.10,
                            ic.isLocked !== undefined ? (ic.isLocked ? 1 : 0) : 1,
                            toJsonString(ic.rowsData, []),
                            toJsonString(ic.totalsData ?? ic.totals, {}),
                            ic.created_by || actor,
                            formatSqlDateTime(ic.created_at) || formatSqlDateTime(new Date()),
                            ic.sipe_sale_id ?? ic.sipeSaleId ?? null,
                            ic.dte_codigo_generacion ?? ic.dteCodigoGeneracion ?? null,
                            ic.dte_numero_control ?? ic.dteNumeroControl ?? null,
                            ic.dte_sello_recepcion ?? ic.dteSelloRecepcion ?? null,
                            ic.dte_status ?? ic.dteStatus ?? 'UNBILLED',
                            formatSqlDateTime(ic.dte_emitted_at ?? ic.dteEmittedAt),
                            toJsonString(ic.dte_payload ?? ic.dtePayload ?? null, null)
                        ];
                    }),
                    { batchSize: 50 }
                );
            }

            if (Array.isArray(tables.settings) && tables.settings.length > 0) {
                await batchInsert(
                    connection,
                    'settings',
                    ['id', 'name', 'logo'],
                    tables.settings.map(st => [
                        st.id || 1,
                        st.name || 'Inventario Pro',
                        (st.logo === undefined || st.logo === null || st.logo === '') ? null : String(st.logo).trim()
                    ]),
                    { suffix: 'ON DUPLICATE KEY UPDATE name = VALUES(name), logo = VALUES(logo)' }
                );
            }

            if (Array.isArray(sanitizedSystemConfig) && sanitizedSystemConfig.length > 0) {
                await batchInsert(
                    connection,
                    'system_config',
                    ['config_key', 'config_value', 'updated_by'],
                    sanitizedSystemConfig.map(sc => [sc.config_key, toJsonString(sc.config_value, {}), sc.updated_by || actor]),
                    { suffix: 'ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_by = VALUES(updated_by)' }
                );
            }

            // Limpiar tablas de sincronización e idempotencia obsoletas tras restauración
            await connection.query('DELETE FROM sync_tombstones').catch(() => {});
            await connection.query('DELETE FROM idempotency_keys').catch(() => {});

            // Calcular last_restore_at con reloj UTC de MySQL (UTC_TIMESTAMP(3)) para invalidar cursores de /sync/changes sin desfase
            let restoredAtIso = new Date().toISOString();
            try {
                const [clockRows] = await connection.query('SELECT UTC_TIMESTAMP(3) AS nowUtc');
                const rawUtc = clockRows?.[0]?.nowUtc;
                if (rawUtc instanceof Date && !Number.isNaN(rawUtc.getTime())) {
                    restoredAtIso = rawUtc.toISOString();
                } else if (typeof rawUtc === 'string' && rawUtc.trim()) {
                    const iso = rawUtc.includes('T') ? rawUtc : `${rawUtc.replace(' ', 'T')}Z`;
                    const parsed = new Date(iso);
                    if (!Number.isNaN(parsed.getTime())) restoredAtIso = parsed.toISOString();
                }
            } catch {
                // Fallback al reloj del proceso en entornos mock
            }

            await connection.query(
                `INSERT INTO system_config (config_key, config_value, updated_by)
                 VALUES ('last_restore_at', ?, ?)
                 ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_by = VALUES(updated_by)`,
                [JSON.stringify({ restoredAt: restoredAtIso, restoredBy: actor }), actor]
            );

            await connection.query('SET FOREIGN_KEY_CHECKS = 1');
            fkChecksRestored = true;

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'RESTORE_BACKUP',
                module: 'settings',
                details: `Restauración completa de base de datos desde respaldo del ${metadata.exportedAt || 'N/A'} (${tables.products.length} productos)`,
                connection
            });

            await connection.commit();
            txStarted = false;
            res.json({
                success: true,
                message: `Respaldo restaurado exitosamente (${tables.products.length} productos, ${(tables.movements || []).length} movimientos).`
            });
        } catch (error) {
            if (connection) {
                try {
                    await connection.query('SET FOREIGN_KEY_CHECKS = 1');
                    fkChecksRestored = true;
                } catch {
                    fkChecksRestored = false;
                }
                if (txStarted) {
                    try { await connection.rollback(); } catch {}
                }
            }
            sendApiError(res, error, 'Error al restaurar el respaldo de base de datos');
        } finally {
            if (connection) {
                if (!fkChecksRestored && typeof connection.destroy === 'function') {
                    connection.destroy();
                } else {
                    connection.release();
                }
            }
        }
    });
};
