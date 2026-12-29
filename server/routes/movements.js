import pool from '../db.js';
import { requirePermission } from '../middleware/permissions.js';
import {
    acquireTransaction,
    logSystemEvent,
    sendApiError,
    recordSyncTombstone,
    checkEntityVersionConflict,
    checkLockedCuts
} from '../utils/helpers.js';

const STRICT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const roundPounds = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

const isValidStrictDate = (dateStr) => {
    if (typeof dateStr !== 'string' || !STRICT_DATE_RE.test(dateStr)) return false;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === m && dt.getUTCDate() === d;
};

const normalizeOptionalTime = (rawTime) => {
    if (rawTime === undefined || rawTime === null) return { valid: true, value: null };
    const trimmed = String(rawTime).trim();
    if (!trimmed) return { valid: true, value: null };
    if (!STRICT_TIME_RE.test(trimmed)) return { valid: false, value: null };
    return { valid: true, value: trimmed };
};

const normalizeTemperature = (rawTemp) => {
    if (rawTemp === undefined || rawTemp === null || String(rawTemp).trim() === '') return null;
    const t = Number(rawTemp);
    if (!Number.isFinite(t) || t < -100 || t > 100) return Number.NaN;
    return Math.round(t * 100) / 100;
};

const queryByMovementIdsChunked = async (tableName, movIds, chunkSize = 500) => {
    if (!Array.isArray(movIds) || movIds.length === 0) return [];
    if (movIds.length <= chunkSize) {
        const [rows] = await pool.query(`SELECT * FROM ${tableName} WHERE movementId IN (?)`, [movIds]);
        return rows;
    }
    const all = [];
    for (let i = 0; i < movIds.length; i += chunkSize) {
        const chunk = movIds.slice(i, i + chunkSize);
        const [rows] = await pool.query(`SELECT * FROM ${tableName} WHERE movementId IN (?)`, [chunk]);
        all.push(...rows);
    }
    return all;
};

const validateMovementItems = (items) => {
    for (const item of items) {
        if (!item?.productId) {
            return 'Cada item del movimiento debe especificar un producto válido.';
        }
        const u = Number(item.qtyUnits ?? 0);
        const p = Number(item.qtyPounds ?? 0);
        const b = Number(item.qtyBaskets ?? 0);
        if (![u, p, b].every(Number.isFinite) || u < 0 || p < 0 || b < 0 || (u === 0 && p === 0 && b === 0)) {
            return 'Las cantidades deben ser positivas y no negativas.';
        }
        if (!Number.isInteger(u) || !Number.isInteger(b)) {
            return 'Las cantidades de unidades y cestas deben ser números enteros.';
        }
        const normTemp = normalizeTemperature(item.temperature);
        if (Number.isNaN(normTemp)) {
            return 'La temperatura del producto debe ser un número finito entre -100 °C y 100 °C.';
        }
    }
    return null;
};

const validateMovementServices = (services) => {
    if (services === undefined || services === null) return null;
    if (!Array.isArray(services)) {
        return 'El campo de servicios extraordinarios debe ser una lista válida.';
    }
    for (const s of services) {
        const qty = s?.quantity !== undefined && s?.quantity !== null ? Number(s.quantity) : 1;
        const val = s?.value !== undefined && s?.value !== null ? Number(s.value) : 0;
        const uPrice = s?.unitPrice !== undefined && s?.unitPrice !== null ? Number(s.unitPrice) : val;
        if (![qty, uPrice, val].every(Number.isFinite) || qty < 0 || uPrice < 0 || val < 0) {
            return 'Los montos y cantidades de servicios extraordinarios deben ser valores finitos y no negativos.';
        }
    }
    return null;
};

export const registerMovementRoutes = (router) => {
    // Movements con soporte de paginación, filtros por fecha y búsqueda server-side
    router.get('/movements', requirePermission('movements', 'view'), async (req, res) => {
        try {
            const { page, limit, offset: rawOffset, startDate, endDate, type, search, envelope } = req.query;
            const hasLimitOrOffset = (limit !== undefined && limit !== '') || (rawOffset !== undefined && rawOffset !== '') || (page !== undefined && page !== '');
            const useEnvelope = (page !== undefined && page !== '') || envelope === 'true';

            let query = "SELECT id, type, equipment, carrier, seal, refType, refNumber, DATE_FORMAT(date, '%Y-%m-%d') as date, timeStart, timeEnd, auditUser, created_at, updated_at FROM movements WHERE 1=1";
            let countQuery = "SELECT COUNT(*) as total FROM movements WHERE 1=1";
            const params = [];
            const countParams = [];

            if (type && type !== 'all') {
                query += " AND type = ?";
                countQuery += " AND type = ?";
                params.push(type);
                countParams.push(type);
            }

            if (startDate !== undefined && startDate !== '') {
                const cleanStart = String(startDate).trim();
                if (!isValidStrictDate(cleanStart)) {
                    return res.status(400).json({ error: 'Formato de startDate inválido. Use estrictamente YYYY-MM-DD.' });
                }
                query += " AND date >= ?";
                countQuery += " AND date >= ?";
                params.push(cleanStart);
                countParams.push(cleanStart);
            }

            if (endDate !== undefined && endDate !== '') {
                const cleanEnd = String(endDate).trim();
                if (!isValidStrictDate(cleanEnd)) {
                    return res.status(400).json({ error: 'Formato de endDate inválido. Use estrictamente YYYY-MM-DD.' });
                }
                query += " AND date <= ?";
                countQuery += " AND date <= ?";
                params.push(cleanEnd);
                countParams.push(cleanEnd);
            }

            if (search && search.trim()) {
                const searchTerm = `%${search.trim()}%`;
                query += " AND (refNumber LIKE ? OR carrier LIKE ? OR equipment LIKE ? OR seal LIKE ?)";
                countQuery += " AND (refNumber LIKE ? OR carrier LIKE ? OR equipment LIKE ? OR seal LIKE ?)";
                params.push(searchTerm, searchTerm, searchTerm, searchTerm);
                countParams.push(searchTerm, searchTerm, searchTerm, searchTerm);
            }

            query += " ORDER BY date DESC, created_at DESC";

            let total = 0;
            let numLimit = 100;
            let numPage = 1;
            let numOffset = 0;

            if (hasLimitOrOffset) {
                const parsedLimit = Number.parseInt(limit, 10);
                numLimit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(1, parsedLimit)) : 100;
                numPage = Math.max(1, Number.parseInt(page, 10) || 1);
                numOffset = rawOffset !== undefined && rawOffset !== ''
                    ? Math.max(0, Number.parseInt(rawOffset, 10) || 0)
                    : (numPage - 1) * numLimit;

                const [countResult] = await pool.query(countQuery, countParams);
                total = countResult[0].total;
                if (typeof res.setHeader === 'function') {
                    res.setHeader('X-Total-Count', String(total));
                }

                query += " LIMIT ? OFFSET ?";
                params.push(numLimit, numOffset);
            }

            const [rows] = await pool.query(query, params);

            if (rows.length === 0) {
                return useEnvelope
                    ? res.json({ data: [], total, page: numPage, limit: numLimit, offset: numOffset, totalPages: 0 })
                    : res.json([]);
            }

            const movIds = rows.map(m => m.id);
            const [allItems, allServices] = await Promise.all([
                queryByMovementIdsChunked('movement_items', movIds),
                queryByMovementIdsChunked('services', movIds)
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

            const results = rows.map(mov => ({
                ...mov,
                items: itemsMap[mov.id] || [],
                services: servicesMap[mov.id] || []
            }));

            if (useEnvelope) {
                const effectiveTotal = hasLimitOrOffset ? total : results.length;
                const effectiveLimit = hasLimitOrOffset ? numLimit : Math.max(1, results.length);
                return res.json({
                    data: results,
                    total: effectiveTotal,
                    page: numPage,
                    limit: effectiveLimit,
                    offset: numOffset,
                    totalPages: effectiveTotal > 0 ? Math.ceil(effectiveTotal / effectiveLimit) : 0
                });
            }

            res.json(results);
        } catch (error) {
            sendApiError(res, error);
        }
    });

    // Crear Movimiento con validación de no negatividad de stock, bloqueo de cortes y actor autenticado
    router.post('/movements', requirePermission('movements', 'create'), async (req, res) => {
        const { id, type, equipment, carrier, seal, refType, refNumber, date, timeStart, timeEnd, items, services } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        if (!id || !type || !date) {
            return res.status(400).json({ error: 'ID, tipo y fecha de movimiento son obligatorios.' });
        }

        if (!['in', 'out'].includes(type)) {
            return res.status(400).json({ error: "Tipo de movimiento inválido. Debe ser 'in' o 'out'." });
        }

        if (!isValidStrictDate(date)) {
            return res.status(400).json({ error: 'Formato de fecha inválido. Use estrictamente YYYY-MM-DD.' });
        }

        const normTimeStart = normalizeOptionalTime(timeStart);
        const normTimeEnd = normalizeOptionalTime(timeEnd);
        if (!normTimeStart.valid || !normTimeEnd.valid) {
            return res.status(400).json({ error: 'Formato de hora inválido. Use HH:MM o HH:MM:SS (00:00 a 23:59).' });
        }

        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'El movimiento debe incluir al menos un producto.' });
        }

        const itemValidationError = validateMovementItems(items);
        if (itemValidationError) {
            return res.status(400).json({ error: itemValidationError });
        }

        const serviceValidationError = validateMovementServices(services);
        if (serviceValidationError) {
            return res.status(400).json({ error: serviceValidationError });
        }

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            // 1. Verificar bloqueo de cortes en la fecha del movimiento
            const lockError = await checkLockedCuts(connection, date);
            if (lockError) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: lockError });
            }

            // 2. Bloquear y verificar existencia de los productos afectados (FOR UPDATE)
            const strictStock = req.body.strictStock === true;
            const stockWarnings = [];
            const productIds = [...new Set(items.map(i => i.productId))];
            const [dbProducts] = await connection.query(
                'SELECT id, sku, description, stockUnits, stockPounds, stockBaskets FROM products WHERE id IN (?) FOR UPDATE',
                [productIds]
            );
            const prodMap = new Map(dbProducts.map(p => [p.id, {
                ...p,
                stockUnits: Number(p.stockUnits || 0),
                stockPounds: Number(p.stockPounds || 0),
                stockBaskets: Number(p.stockBaskets || 0)
            }]));

            // Verificar que todos los productos existan en el catálogo y evaluar disponibilidad en salidas
            const requiredMap = new Map();
            for (const item of items) {
                const cur = requiredMap.get(item.productId) || { u: 0, p: 0, b: 0 };
                cur.u += Number(item.qtyUnits) || 0;
                cur.p += Number(item.qtyPounds) || 0;
                cur.b += Number(item.qtyBaskets) || 0;
                requiredMap.set(item.productId, cur);
            }

            for (const [prodId, reqQty] of requiredMap.entries()) {
                const prod = prodMap.get(prodId);
                if (!prod) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(404).json({ error: `Producto con ID '${prodId}' no existe en el catálogo.` });
                }
                if (type === 'out' && (prod.stockUnits < reqQty.u || (prod.stockPounds - reqQty.p) < -0.0001 || prod.stockBaskets < reqQty.b)) {
                    const warnMsg = `Saldo contable superado en salida de '${prod.sku}'. Solicitado: [${reqQty.u}u, ${reqQty.p}lbs, ${reqQty.b}can]. Disponible contable: [${prod.stockUnits}u, ${prod.stockPounds}lbs, ${prod.stockBaskets}can].`;
                    if (strictStock) {
                        await connection.rollback();
                        txStarted = false;
                        return res.status(400).json({
                            error: `Stock insuficiente para salida de '${prod.sku}'. Solicitado: [${reqQty.u}u, ${reqQty.p}lbs, ${reqQty.b}can]. Disponible actual: [${prod.stockUnits}u, ${prod.stockPounds}lbs, ${prod.stockBaskets}can].`
                        });
                    }
                    stockWarnings.push(warnMsg);
                }
            }

            // 3. Insertar encabezado del movimiento
            await connection.query(
                'INSERT INTO movements (id, type, equipment, carrier, seal, refType, refNumber, date, timeStart, timeEnd, auditUser) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [id, type, equipment || '', carrier || '', seal || '', refType || '', refNumber || '', date, normTimeStart.value, normTimeEnd.value, actor]
            );
            await connection.query(
                "DELETE FROM sync_tombstones WHERE entity_type = 'movements' AND entity_id = ?",
                [String(id)]
            ).catch(() => {});

            // 4. Insertar items y actualizar existencias
            for (const item of items) {
                const safePounds = roundPounds(item.qtyPounds || 0);
                const safeTemp = normalizeTemperature(item.temperature);
                await connection.query(
                    'INSERT INTO movement_items (movementId, productId, temperature, qtyUnits, qtyPounds, qtyBaskets) VALUES (?, ?, ?, ?, ?, ?)',
                    [id, item.productId, safeTemp, item.qtyUnits || 0, safePounds, item.qtyBaskets || 0]
                );

                const multiplier = type === 'in' ? 1 : -1;
                await connection.query(
                    'UPDATE products SET stockUnits = COALESCE(stockUnits, 0) + ?, stockPounds = ROUND(COALESCE(stockPounds, 0) + ?, 3), stockBaskets = COALESCE(stockBaskets, 0) + ? WHERE id = ?',
                    [Number(item.qtyUnits || 0) * multiplier, roundPounds(safePounds * multiplier), Number(item.qtyBaskets || 0) * multiplier, item.productId]
                );
            }

            // 5. Insertar servicios extraordinarios si aplican
            if (services && services.length > 0) {
                for (const s of services) {
                    const qty = s.quantity !== undefined && s.quantity !== null ? Number(s.quantity) : 1;
                    const val = Number(s.value || 0);
                    const uPrice = s.unitPrice !== undefined && s.unitPrice !== null ? Number(s.unitPrice) : val;
                    await connection.query(
                        'INSERT INTO services (movementId, description, quantity, unitPrice, value) VALUES (?, ?, ?, ?, ?)',
                        [id, s.description || '', qty, uPrice, val]
                    );
                }
            }

            let updatedAt = new Date().toISOString();
            try {
                const [tsRows] = await connection.query('SELECT updated_at FROM movements WHERE id = ? LIMIT 1', [id]);
                if (tsRows?.[0]?.updated_at) {
                    updatedAt = tsRows[0].updated_at instanceof Date
                        ? tsRows[0].updated_at.toISOString()
                        : tsRows[0].updated_at;
                }
            } catch {
                // Fallback a timestamp actual si el mock no devuelve filas
            }

            // 6. Auditoría inmutable dentro de la misma transacción
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: type === 'in' ? 'MOVEMENT_IN' : 'MOVEMENT_OUT',
                module: 'movements',
                details: `Creación de movimiento de ${type === 'in' ? 'Entrada' : 'Salida'} ID '${id}' (Ref: ${refType || ''} ${refNumber || ''}, ${items.length} productos)`,
                connection
            });

            await connection.commit();
            txStarted = false;
            res.json({ success: true, id, updated_at: updatedAt, ...(stockWarnings.length > 0 ? { stockWarnings } : {}) });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: `El movimiento con ID "${id}" ya fue registrado.` });
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    // Modificar Movimiento con verificación de deltas de stock y bloqueo de cortes
    router.put('/movements/:id', requirePermission('movements', 'edit'), async (req, res) => {
        const { id } = req.params;
        const { type, equipment, carrier, seal, refType, refNumber, date, timeStart, timeEnd, items, services } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        if (!type || !date || !items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'Tipo, fecha y productos son obligatorios.' });
        }

        if (!['in', 'out'].includes(type)) {
            return res.status(400).json({ error: "Tipo de movimiento inválido. Debe ser 'in' o 'out'." });
        }

        if (!isValidStrictDate(date)) {
            return res.status(400).json({ error: 'Formato de fecha inválido. Use estrictamente YYYY-MM-DD.' });
        }

        const normTimeStart = normalizeOptionalTime(timeStart);
        const normTimeEnd = normalizeOptionalTime(timeEnd);
        if (!normTimeStart.valid || !normTimeEnd.valid) {
            return res.status(400).json({ error: 'Formato de hora inválido. Use HH:MM o HH:MM:SS (00:00 a 23:59).' });
        }

        const itemValidationError = validateMovementItems(items);
        if (itemValidationError) {
            return res.status(400).json({ error: itemValidationError });
        }

        const serviceValidationError = validateMovementServices(services);
        if (serviceValidationError) {
            return res.status(400).json({ error: serviceValidationError });
        }

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [movementRows] = await connection.query(
                "SELECT id, type, equipment, carrier, seal, refType, refNumber, DATE_FORMAT(date, '%Y-%m-%d') as date, timeStart, timeEnd, auditUser, created_at, updated_at FROM movements WHERE id = ? FOR UPDATE",
                [id]
            );

            if (movementRows.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Movimiento no encontrado.' });
            }

            const existingMov = movementRows[0];

            if (checkEntityVersionConflict(req, existingMov)) {
                const [[serverItems], [serverServices]] = await Promise.all([
                    connection.query('SELECT * FROM movement_items WHERE movementId = ?', [id]),
                    connection.query('SELECT * FROM services WHERE movementId = ?', [id])
                ]);
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: 'El movimiento fue modificado por otro usuario mientras trabajabas sin conexión.',
                    code: 'VERSION_CONFLICT',
                    serverRecord: {
                        ...existingMov,
                        items: serverItems || [],
                        services: serverServices || []
                    }
                });
            }

            // Verificar bloqueo de cortes en la fecha previa y en la nueva fecha
            const lockOldError = await checkLockedCuts(connection, existingMov.date);
            if (lockOldError) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: lockOldError });
            }
            if (existingMov.date !== date) {
                const lockNewError = await checkLockedCuts(connection, date);
                if (lockNewError) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(409).json({ error: lockNewError });
                }
            }

            // Obtener items anteriores para calcular el delta neto
            const [previousItems] = await connection.query(
                'SELECT productId, qtyUnits, qtyPounds, qtyBaskets FROM movement_items WHERE movementId = ?',
                [id]
            );

            // Bloquear todos los productos involucrados (anteriores y nuevos)
            const allProductIds = [...new Set([
                ...previousItems.map(i => i.productId),
                ...items.map(i => i.productId)
            ].filter(Boolean))];

            let dbProducts = [];
            if (allProductIds.length > 0) {
                [dbProducts] = await connection.query(
                    'SELECT id, sku, stockUnits, stockPounds, stockBaskets FROM products WHERE id IN (?) FOR UPDATE',
                    [allProductIds]
                );
            }

            const prodMap = new Map(dbProducts.map(p => [p.id, {
                ...p,
                stockUnits: Number(p.stockUnits || 0),
                stockPounds: Number(p.stockPounds || 0),
                stockBaskets: Number(p.stockBaskets || 0)
            }]));

            // 1. Simular reversión del movimiento anterior
            const prevMultiplier = existingMov.type === 'in' ? -1 : 1;
            for (const prev of previousItems) {
                const p = prodMap.get(prev.productId);
                if (p) {
                    p.stockUnits += Number(prev.qtyUnits || 0) * prevMultiplier;
                    p.stockPounds = roundPounds(p.stockPounds + Number(prev.qtyPounds || 0) * prevMultiplier);
                    p.stockBaskets += Number(prev.qtyBaskets || 0) * prevMultiplier;
                }
            }

            // 2. Simular aplicación del nuevo movimiento
            const newMultiplier = type === 'in' ? 1 : -1;
            for (const nextItem of items) {
                const p = prodMap.get(nextItem.productId);
                if (!p) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(404).json({ error: `Producto '${nextItem.productId}' no existe.` });
                }
                p.stockUnits += Number(nextItem.qtyUnits || 0) * newMultiplier;
                p.stockPounds = roundPounds(p.stockPounds + Number(nextItem.qtyPounds || 0) * newMultiplier);
                p.stockBaskets += Number(nextItem.qtyBaskets || 0) * newMultiplier;
            }

            // 3. Comprobar que ningún producto quede con saldo negativo si strictStock está activo
            const strictStock = req.body.strictStock === true;
            if (strictStock) {
                for (const p of prodMap.values()) {
                    if (p.stockUnits < 0 || p.stockPounds < -0.0001 || p.stockBaskets < 0) {
                        await connection.rollback();
                        txStarted = false;
                        return res.status(400).json({
                            error: `La modificación del movimiento generaría existencias negativas para '${p.sku}'. Saldo resultante: [${p.stockUnits}u, ${p.stockPounds}lbs, ${p.stockBaskets}can].`
                        });
                    }
                }
            }

            // 4. Aplicar reversión real de productos anteriores
            for (const item of previousItems) {
                await connection.query(
                    'UPDATE products SET stockUnits = COALESCE(stockUnits, 0) + ?, stockPounds = ROUND(COALESCE(stockPounds, 0) + ?, 3), stockBaskets = COALESCE(stockBaskets, 0) + ? WHERE id = ?',
                    [Number(item.qtyUnits || 0) * prevMultiplier, roundPounds(Number(item.qtyPounds || 0) * prevMultiplier), Number(item.qtyBaskets || 0) * prevMultiplier, item.productId]
                );
            }

            // 5. Actualizar encabezado del movimiento (forzar updated_at para que /sync/changes capture cambios solo en ítems/servicios)
            await connection.query(
                'UPDATE movements SET type = ?, equipment = ?, carrier = ?, seal = ?, refType = ?, refNumber = ?, date = ?, timeStart = ?, timeEnd = ?, auditUser = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
                [type, equipment || '', carrier || '', seal || '', refType || '', refNumber || '', date, normTimeStart.value, normTimeEnd.value, actor, id]
            );

            // 6. Reemplazar items y servicios
            await connection.query('DELETE FROM movement_items WHERE movementId = ?', [id]);
            await connection.query('DELETE FROM services WHERE movementId = ?', [id]);

            for (const item of items) {
                const safePounds = roundPounds(item.qtyPounds || 0);
                const safeTemp = normalizeTemperature(item.temperature);
                await connection.query(
                    'INSERT INTO movement_items (movementId, productId, temperature, qtyUnits, qtyPounds, qtyBaskets) VALUES (?, ?, ?, ?, ?, ?)',
                    [id, item.productId, safeTemp, item.qtyUnits || 0, safePounds, item.qtyBaskets || 0]
                );
                await connection.query(
                    'UPDATE products SET stockUnits = COALESCE(stockUnits, 0) + ?, stockPounds = ROUND(COALESCE(stockPounds, 0) + ?, 3), stockBaskets = COALESCE(stockBaskets, 0) + ? WHERE id = ?',
                    [Number(item.qtyUnits || 0) * newMultiplier, roundPounds(safePounds * newMultiplier), Number(item.qtyBaskets || 0) * newMultiplier, item.productId]
                );
            }

            if (services && services.length > 0) {
                for (const service of services) {
                    const qty = service.quantity !== undefined && service.quantity !== null ? Number(service.quantity) : 1;
                    const val = Number(service.value || 0);
                    const uPrice = service.unitPrice !== undefined && service.unitPrice !== null ? Number(service.unitPrice) : val;
                    await connection.query(
                        'INSERT INTO services (movementId, description, quantity, unitPrice, value) VALUES (?, ?, ?, ?, ?)',
                        [id, service.description || '', qty, uPrice, val]
                    );
                }
            }

            let updatedAt = new Date().toISOString();
            try {
                const [tsRows] = await connection.query('SELECT updated_at FROM movements WHERE id = ? LIMIT 1', [id]);
                if (tsRows?.[0]?.updated_at) {
                    updatedAt = tsRows[0].updated_at instanceof Date
                        ? tsRows[0].updated_at.toISOString()
                        : tsRows[0].updated_at;
                }
            } catch {
                // Fallback a timestamp actual si el mock no devuelve filas
            }

            // Auditoría dentro de la misma transacción
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_MOVEMENT',
                module: 'movements',
                details: `Modificación de movimiento ID '${id}' (Tipo: ${type}, Ref: ${refType || ''} ${refNumber || ''})`,
                connection
            });

            await connection.commit();
            txStarted = false;
            res.json({ success: true, updated_at: updatedAt });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    // Eliminar Movimiento con verificación de no negatividad de stock, bloqueo FOR UPDATE y bloqueo de cortes
    router.delete('/movements/:id', requirePermission('movements', 'delete'), async (req, res) => {
        const { id } = req.params;
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        let connection;
        let txStarted = false;

        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [movRows] = await connection.query(
                "SELECT *, DATE_FORMAT(date, '%Y-%m-%d') as dateStr FROM movements WHERE id=? FOR UPDATE",
                [id]
            );
            if (movRows.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Movimiento no encontrado.' });
            }

            const mov = movRows[0];

            // Verificar si la fecha pertenece a un corte bloqueado
            const lockError = await checkLockedCuts(connection, mov.dateStr);
            if (lockError) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: lockError });
            }

            const [items] = await connection.query('SELECT * FROM movement_items WHERE movementId=?', [id]);
            const multiplier = mov.type === 'in' ? -1 : 1;

            // Bloquear siempre las filas de productos afectados antes de revertir stock
            const productIds = [...new Set(items.map(i => i.productId).filter(Boolean))];
            let prodMap = new Map();
            if (productIds.length > 0) {
                const [dbProducts] = await connection.query(
                    'SELECT id, sku, stockUnits, stockPounds, stockBaskets FROM products WHERE id IN (?) FOR UPDATE',
                    [productIds]
                );
                prodMap = new Map(dbProducts.map(p => [p.id, {
                    ...p,
                    stockUnits: Number(p.stockUnits || 0),
                    stockPounds: Number(p.stockPounds || 0),
                    stockBaskets: Number(p.stockBaskets || 0)
                }]));
            }

            // Si eliminamos una entrada ('in') y strictStock está activo, verificar que no queden negativas
            const strictStock = req.query.strictStock === 'true' || req.body?.strictStock === true;
            if (strictStock && mov.type === 'in' && items.length > 0) {
                for (const item of items) {
                    const p = prodMap.get(item.productId);
                    if (p) {
                        p.stockUnits -= Number(item.qtyUnits || 0);
                        p.stockPounds -= Number(item.qtyPounds || 0);
                        p.stockBaskets -= Number(item.qtyBaskets || 0);
                        if (p.stockUnits < 0 || p.stockPounds < -0.0001 || p.stockBaskets < 0) {
                            await connection.rollback();
                            txStarted = false;
                            return res.status(400).json({
                                error: `No es posible eliminar el movimiento de entrada: las existencias de '${p.sku}' ya fueron consumidas por salidas posteriores. Saldo restante sería [${p.stockUnits}u, ${p.stockPounds}lbs, ${p.stockBaskets}can].`
                            });
                        }
                    }
                }
            }

            // Revertir stock
            for (const item of items) {
                await connection.query(
                    'UPDATE products SET stockUnits = COALESCE(stockUnits, 0) + ?, stockPounds = ROUND(COALESCE(stockPounds, 0) + ?, 3), stockBaskets = COALESCE(stockBaskets, 0) + ? WHERE id = ?',
                    [Number(item.qtyUnits || 0) * multiplier, roundPounds(Number(item.qtyPounds || 0) * multiplier), Number(item.qtyBaskets || 0) * multiplier, item.productId]
                );
            }

            await connection.query('DELETE FROM movements WHERE id=?', [id]);
            await recordSyncTombstone('movements', id, actor, connection);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_MOVEMENT',
                module: 'movements',
                details: `Eliminación de movimiento ID '${id}' (Tipo: ${mov.type}, Ref: ${mov.refType || ''} ${mov.refNumber || ''})`,
                connection
            });

            await connection.commit();
            txStarted = false;
            res.json({ success: true });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });
};
