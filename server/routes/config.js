import pool from '../db.js';
import { randomUUID } from 'node:crypto';
import { requirePermission } from '../middleware/permissions.js';
import {
    DEFAULT_CONTRACT_RATES,
    acquireTransaction,
    isValidSettingsLogo,
    logSystemEvent,
    safeJsonParse,
    sendApiError
} from '../utils/helpers.js';

const isNonNegativeFinite = (v) => Number.isFinite(v) && v >= 0;
const ALLOWED_CATEGORY_UNITS = new Set(['units', 'pounds', 'baskets']);

export const registerConfigRoutes = (router) => {
    router.get('/config', async (req, res) => {
        try {
            const [categories] = await pool.query('SELECT * FROM categories');
            const [docTypes] = await pool.query('SELECT * FROM document_types');
            res.json({ categories, docTypes });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/config/categories', requirePermission('settings', 'edit'), async (req, res) => {
        const { name, unit_type } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const cleanName = String(name || '').trim();
        if (!cleanName || cleanName.length > 100) {
            return res.status(400).json({ error: 'El nombre de la categoría es obligatorio (máx. 100 caracteres).' });
        }
        const resolvedUnit = unit_type !== undefined && unit_type !== null && String(unit_type).trim() !== ''
            ? String(unit_type).trim()
            : 'units';
        if (!ALLOWED_CATEGORY_UNITS.has(resolvedUnit)) {
            return res.status(400).json({ error: "Tipo de unidad inválido. Valores permitidos: 'units', 'pounds' o 'baskets'." });
        }
        try {
            await pool.query('INSERT INTO categories (name, unit_type) VALUES (?, ?)', [cleanName, resolvedUnit]);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CREATE_CATEGORY',
                module: 'settings',
                details: `Creación de categoría '${cleanName}' (unidad: ${resolvedUnit})`
            });
            res.json({ success: true });
        } catch (error) {
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: `La categoría "${cleanName}" ya existe.` });
            }
            sendApiError(res, error);
        }
    });

    router.put('/config/categories/:name', requirePermission('settings', 'edit'), async (req, res) => {
        const { unit_type } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const resolvedUnit = String(unit_type || '').trim();
        if (!ALLOWED_CATEGORY_UNITS.has(resolvedUnit)) {
            return res.status(400).json({ error: "Tipo de unidad inválido. Valores permitidos: 'units', 'pounds' o 'baskets'." });
        }
        try {
            const [result] = await pool.query('UPDATE categories SET unit_type=? WHERE name=?', [resolvedUnit, req.params.name]);
            if (!result || Number(result.affectedRows) === 0) {
                return res.status(404).json({ error: `Categoría "${req.params.name}" no encontrada.` });
            }
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_CATEGORY',
                module: 'settings',
                details: `Actualización de categoría '${req.params.name}' (unidad: ${resolvedUnit})`
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.delete('/config/categories/:name', requirePermission('settings', 'edit'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        try {
            const [refRows] = await pool.query('SELECT COUNT(*) as cnt FROM products WHERE category = ?', [req.params.name]);
            if (Number(refRows?.[0]?.cnt || 0) > 0) {
                return res.status(409).json({
                    error: `No se puede eliminar la categoría "${req.params.name}" porque está asignada a ${refRows[0].cnt} producto(s).`
                });
            }
            const [result] = await pool.query('DELETE FROM categories WHERE name = ?', [req.params.name]);
            if (!result || Number(result.affectedRows) === 0) {
                return res.status(404).json({ error: `Categoría "${req.params.name}" no encontrada.` });
            }
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_CATEGORY',
                module: 'settings',
                details: `Eliminación de categoría '${req.params.name}'`
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/config/document-types', requirePermission('settings', 'edit'), async (req, res) => {
        const { name } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const cleanName = String(name || '').trim();
        if (!cleanName || cleanName.length > 100) {
            return res.status(400).json({ error: 'El nombre del tipo de documento es obligatorio (máx. 100 caracteres).' });
        }
        try {
            await pool.query('INSERT INTO document_types (name) VALUES (?)', [cleanName]);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CREATE_DOCUMENT_TYPE',
                module: 'settings',
                details: `Creación de tipo de documento '${cleanName}'`
            });
            res.json({ success: true });
        } catch (error) {
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: `El tipo de documento "${cleanName}" ya existe.` });
            }
            sendApiError(res, error);
        }
    });

    router.delete('/config/document-types/:name', requirePermission('settings', 'edit'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        try {
            const [refRows] = await pool.query('SELECT COUNT(*) as cnt FROM movements WHERE refType = ?', [req.params.name]);
            if (Number(refRows?.[0]?.cnt || 0) > 0) {
                return res.status(409).json({
                    error: `No se puede eliminar el tipo de documento "${req.params.name}" porque está referenciado en ${refRows[0].cnt} movimiento(s).`
                });
            }
            const [result] = await pool.query('DELETE FROM document_types WHERE name = ?', [req.params.name]);
            if (!result || Number(result.affectedRows) === 0) {
                return res.status(404).json({ error: `Tipo de documento "${req.params.name}" no encontrado.` });
            }
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_DOCUMENT_TYPE',
                module: 'settings',
                details: `Eliminación de tipo de documento '${req.params.name}'`
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    // Lectura de marca pública (name, logo) permitida a cualquier usuario autenticado (congruente con /api/bootstrap)
    router.get('/settings', async (req, res) => {
        try {
            const [rows] = await pool.query('SELECT id, name, logo FROM settings WHERE id = 1');
            res.json(rows[0] || { name: 'Inventario Pro', logo: null });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/settings', requirePermission('settings', 'edit'), async (req, res) => {
        const { name, logo } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const cleanName = String(name ?? '').trim();

        if (!cleanName || cleanName.length > 150) {
            return res.status(400).json({
                error: 'El nombre del almacén o sistema es obligatorio (máx. 150 caracteres).'
            });
        }

        if (!isValidSettingsLogo(logo)) {
            return res.status(400).json({
                error: 'Formato de logotipo inválido. Solo se permiten imágenes PNG, JPEG o WEBP en Base64 (máx. ~2 MB).'
            });
        }

        const cleanLogo = (logo === undefined || logo === null || logo === '') ? null : logo.trim();

        try {
            await pool.query(
                'INSERT INTO settings (id, name, logo) VALUES (1, ?, ?) ON DUPLICATE KEY UPDATE name = ?, logo = ?',
                [cleanName, cleanLogo, cleanName, cleanLogo]
            );

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_SETTINGS',
                module: 'settings',
                details: 'Actualización de configuración general de almacén'
            });

            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    // Versions & Changelog
    router.get('/versions', async (req, res) => {
        try {
            const [rows] = await pool.query("SELECT id, version, description, changes, author, DATE_FORMAT(created_at, '%Y-%m-%d') as date, DATE_FORMAT(created_at, '%H:%i') as time FROM versions ORDER BY created_at DESC, id DESC");
            const parsed = rows.map(v => {
                const parsedChanges = v.changes ? safeJsonParse(v.changes, [v.changes]) : [];
                return { ...v, changes: Array.isArray(parsedChanges) ? parsedChanges : [parsedChanges] };
            });
            res.json(parsed);
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/versions', requirePermission('security-changelog', 'create'), async (req, res) => {
        const { description, changes } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        let connection;
        let txStarted = false;

        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [colRows] = await connection.query("SHOW COLUMNS FROM versions WHERE Field IN ('id', 'date')");
            const idCol = colRows.find(c => c.Field === 'id');
            const hasDateCol = colRows.some(c => c.Field === 'date');
            const isAutoIncId = Boolean(
                idCol && (String(idCol.Extra || '').toLowerCase().includes('auto_increment') || /^int|^bigint/i.test(String(idCol.Type || '')))
            );

            const localDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/El_Salvador' });
            const changesJson = changes ? JSON.stringify(Array.isArray(changes) ? changes : [changes]) : '[]';

            let nextVersion;
            if (isAutoIncId) {
                const [maxRows] = await connection.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM versions FOR UPDATE');
                nextVersion = `V${Number(maxRows[0]?.maxId || 0) + 1}`;
                if (hasDateCol) {
                    await connection.query(
                        'INSERT INTO versions (version, date, description, changes, author) VALUES (?, ?, ?, ?, ?)',
                        [nextVersion, localDate, description || '', changesJson, actor]
                    );
                } else {
                    await connection.query(
                        'INSERT INTO versions (version, description, changes, author) VALUES (?, ?, ?, ?)',
                        [nextVersion, description || '', changesJson, actor]
                    );
                }
            } else {
                const [maxVerRows] = await connection.query(
                    "SELECT COALESCE(MAX(CAST(SUBSTRING(version, 2) AS UNSIGNED)), 0) AS maxNum FROM versions WHERE version REGEXP '^V[0-9]+$' FOR UPDATE"
                );
                nextVersion = `V${Number(maxVerRows[0]?.maxNum || 0) + 1}`;
                const versionId = randomUUID();
                if (hasDateCol) {
                    await connection.query(
                        'INSERT INTO versions (id, version, date, description, changes, author) VALUES (?, ?, ?, ?, ?, ?)',
                        [versionId, nextVersion, localDate, description || '', changesJson, actor]
                    );
                } else {
                    await connection.query(
                        'INSERT INTO versions (id, version, description, changes, author) VALUES (?, ?, ?, ?, ?)',
                        [versionId, nextVersion, description || '', changesJson, actor]
                    );
                }
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CREATE_VERSION',
                module: 'security-changelog',
                details: `Publicación de nueva versión '${nextVersion}': ${description || ''}`,
                connection
            });

            await connection.commit();
            txStarted = false;
            res.json({ success: true, version: nextVersion });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    router.delete('/versions/:id', requirePermission('security-changelog', 'delete'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        try {
            const [result] = await pool.query('DELETE FROM versions WHERE id=?', [req.params.id]);
            if (!result || Number(result.affectedRows) === 0) {
                return res.status(404).json({ error: 'Versión no encontrada.' });
            }
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_VERSION',
                module: 'security-changelog',
                details: `Eliminación de versión ID ${req.params.id}`
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    // ==========================================
    // TARIFAS Y PARÁMETROS DINÁMICOS DE CONTRATO
    // ==========================================
    router.get('/contract-rates', async (req, res) => {
        try {
            const [rows] = await pool.query(
                "SELECT config_value, updated_by, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') as updated_at FROM system_config WHERE config_key = 'contract_rates' LIMIT 1"
            );

            if (rows.length === 0) {
                await pool.query(
                    "INSERT IGNORE INTO system_config (config_key, config_value, updated_by) VALUES ('contract_rates', ?, 'Sistema')",
                    [JSON.stringify(DEFAULT_CONTRACT_RATES)]
                );
                return res.json({
                    ...DEFAULT_CONTRACT_RATES,
                    updatedBy: 'Sistema',
                    updatedAt: new Date().toISOString()
                });
            }

            const stored = rows[0].config_value ? (safeJsonParse(rows[0].config_value, {}) || {}) : {};

            res.json({
                ...DEFAULT_CONTRACT_RATES,
                ...stored,
                temperatureRates: {
                    ...DEFAULT_CONTRACT_RATES.temperatureRates,
                    ...(stored.temperatureRates || {})
                },
                extraServicePresets: Array.isArray(stored.extraServicePresets) && stored.extraServicePresets.length > 0
                    ? stored.extraServicePresets
                    : DEFAULT_CONTRACT_RATES.extraServicePresets,
                updatedBy: rows[0].updated_by || 'Sistema',
                updatedAt: rows[0].updated_at || null
            });
        } catch (error) {
            console.error('Error fetching contract rates:', error);
            sendApiError(res, error);
        }
    });

    router.put('/contract-rates', requirePermission('settings', 'edit'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [existingRows] = await connection.query(
                "SELECT config_value FROM system_config WHERE config_key = 'contract_rates' LIMIT 1 FOR UPDATE"
            );
            let current = { ...DEFAULT_CONTRACT_RATES };
            if (existingRows.length > 0 && existingRows[0].config_value) {
                const parsed = safeJsonParse(existingRows[0].config_value, null);
                if (parsed && typeof parsed === 'object') {
                    current = { ...DEFAULT_CONTRACT_RATES, ...parsed };
                }
            }

            const incoming = req.body || {};

            const defaultStorageRatePounds = incoming.defaultStorageRatePounds !== undefined
                ? Number(incoming.defaultStorageRatePounds)
                : current.defaultStorageRatePounds;
            const defaultStorageRateBaskets = incoming.defaultStorageRateBaskets !== undefined
                ? Number(incoming.defaultStorageRateBaskets)
                : current.defaultStorageRateBaskets;
            const palletBasketCapacity = incoming.palletBasketCapacity !== undefined
                ? Number(incoming.palletBasketCapacity)
                : current.palletBasketCapacity;
            const ivaRate = incoming.ivaRate !== undefined
                ? Number(incoming.ivaRate)
                : current.ivaRate;
            const insuranceRate = incoming.insuranceRate !== undefined
                ? Number(incoming.insuranceRate)
                : current.insuranceRate;

            if (
                !isNonNegativeFinite(defaultStorageRatePounds) ||
                !isNonNegativeFinite(defaultStorageRateBaskets) ||
                !Number.isFinite(palletBasketCapacity) || palletBasketCapacity <= 0 ||
                !isNonNegativeFinite(ivaRate) || ivaRate > 1 ||
                !isNonNegativeFinite(insuranceRate)
            ) {
                await connection.rollback();
                txStarted = false;
                return res.status(400).json({
                    error: 'Las tarifas deben ser valores finitos no negativos, la capacidad por tarima debe ser mayor a 0 y el IVA estar entre 0 y 1.'
                });
            }

            let cutoffs = current.cutoffs;
            if (incoming.cutoffs !== undefined) {
                if (!Array.isArray(incoming.cutoffs) || incoming.cutoffs.length === 0) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(400).json({ error: 'Los días de corte (cutoffs) deben ser una lista válida.' });
                }
                cutoffs = incoming.cutoffs.map(Number);
                if (!cutoffs.every(d => Number.isInteger(d) && d >= 1 && d <= 31)) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(400).json({ error: 'Cada día de corte debe ser un entero entre 1 y 31.' });
                }
            }

            let temperatureRates = current.temperatureRates;
            if (incoming.temperatureRates !== undefined) {
                if (!incoming.temperatureRates || typeof incoming.temperatureRates !== 'object' || Array.isArray(incoming.temperatureRates)) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(400).json({ error: 'temperatureRates debe ser un objeto válido.' });
                }
                const validatedTempRates = { ...current.temperatureRates };
                const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
                for (const [k, v] of Object.entries(incoming.temperatureRates)) {
                    if (FORBIDDEN_KEYS.has(k)) continue;
                    const numV = Number(v);
                    if (!isNonNegativeFinite(numV)) {
                        await connection.rollback();
                        txStarted = false;
                        return res.status(400).json({ error: `Tarifa de temperatura inválida para '${k}'. Debe ser numérica finita >= 0.` });
                    }
                    validatedTempRates[k] = numV;
                }
                temperatureRates = validatedTempRates;
            }

            let extraServicePresets = current.extraServicePresets;
            if (incoming.extraServicePresets !== undefined) {
                if (!Array.isArray(incoming.extraServicePresets)) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(400).json({ error: 'extraServicePresets debe ser una lista válida.' });
                }
                for (const preset of incoming.extraServicePresets) {
                    const price = Number(preset?.unitPrice);
                    if (!isNonNegativeFinite(price)) {
                        await connection.rollback();
                        txStarted = false;
                        return res.status(400).json({ error: `Precio inválido en servicio extraordinario '${preset?.label || preset?.id || ''}'.` });
                    }
                }
                extraServicePresets = incoming.extraServicePresets;
            }

            const merged = {
                clientName: incoming.clientName !== undefined ? String(incoming.clientName).trim() : current.clientName,
                contractorName: incoming.contractorName !== undefined ? String(incoming.contractorName).trim() : current.contractorName,
                facility: incoming.facility !== undefined ? String(incoming.facility).trim() : current.facility,
                period: incoming.period !== undefined ? String(incoming.period).trim() : current.period,
                cutoffs,
                defaultStorageRatePounds,
                defaultStorageRateBaskets,
                palletBasketCapacity,
                ivaRate,
                insuranceRate,
                extraServicePresets,
                temperatureRates
            };

            await connection.query(
                `INSERT INTO system_config (config_key, config_value, updated_by)
                 VALUES ('contract_rates', ?, ?)
                 ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_by = VALUES(updated_by)`,
                [JSON.stringify(merged), actor]
            );

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_CONTRACT_RATES',
                module: 'settings',
                details: `Actualización de tarifas y parámetros de contrato (${merged.period})`,
                connection
            });

            await connection.commit();
            txStarted = false;

            res.json({
                success: true,
                contractRates: {
                    ...merged,
                    updatedBy: actor,
                    updatedAt: new Date().toISOString()
                }
            });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            console.error('Error updating contract rates:', error);
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });
};
