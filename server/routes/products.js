import pool from '../db.js';
import { randomUUID } from 'node:crypto';
import { hasModulePermission } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permissions.js';
import {
    acquireTransaction,
    checkLockedCuts,
    logSystemEvent,
    sendApiError,
    recordSyncTombstone,
    checkEntityVersionConflict
} from '../utils/helpers.js';

const STRICT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const roundPounds = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const roundPrice = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

const isValidStrictDate = (dateStr) => {
    if (typeof dateStr !== 'string' || !STRICT_DATE_RE.test(dateStr)) return false;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === m && dt.getUTCDate() === d;
};

export const registerProductRoutes = (router) => {
    // Products con soporte de paginación y búsqueda server-side
    router.get('/products', requirePermission('products', 'view'), async (req, res) => {
        try {
            const { page, limit, category, search, sortBy } = req.query;
            const isPaginated = limit !== undefined && limit !== '';

            let query = 'SELECT * FROM products WHERE 1=1';
            let countQuery = 'SELECT COUNT(*) as total FROM products WHERE 1=1';
            const params = [];
            const countParams = [];

            if (category && category !== 'all') {
                query += ' AND category = ?';
                countQuery += ' AND category = ?';
                params.push(category);
                countParams.push(category);
            }

            if (search && search.trim()) {
                const searchTerm = `%${search.trim()}%`;
                query += ' AND (sku LIKE ? OR description LIKE ?)';
                countQuery += ' AND (sku LIKE ? OR description LIKE ?)';
                params.push(searchTerm, searchTerm);
                countParams.push(searchTerm, searchTerm);
            }

            if (sortBy === 'sku-asc') query += ' ORDER BY sku ASC';
            else if (sortBy === 'sku-desc') query += ' ORDER BY sku DESC';
            else if (sortBy === 'price-asc') query += ' ORDER BY price ASC';
            else if (sortBy === 'price-desc') query += ' ORDER BY price DESC';
            else if (sortBy === 'description-asc') query += ' ORDER BY description ASC';
            else query += ' ORDER BY created_at DESC';

            if (isPaginated) {
                const parsedLimit = Number.parseInt(limit, 10);
                const numLimit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(1, parsedLimit)) : 50;
                const numPage = Math.max(1, Number.parseInt(page, 10) || 1);
                const offset = (numPage - 1) * numLimit;

                query += ' LIMIT ? OFFSET ?';
                params.push(numLimit, offset);

                const [rows] = await pool.query(query, params);
                const [countResult] = await pool.query(countQuery, countParams);
                const total = countResult[0].total;

                return res.json({
                    data: rows,
                    total,
                    page: numPage,
                    limit: numLimit,
                    totalPages: Math.ceil(total / numLimit)
                });
            }

            const [rows] = await pool.query(query, params);
            res.json(rows);
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/products', requirePermission('products', 'create'), async (req, res) => {
        const { id, sku, description, category, price, stockUnits, stockPounds, stockBaskets } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        const numPrice = price !== undefined && price !== null && price !== '' ? Number(price) : 0;
        const numUnits = stockUnits !== undefined && stockUnits !== null && stockUnits !== '' ? Number(stockUnits) : 0;
        const numPounds = stockPounds !== undefined && stockPounds !== null && stockPounds !== '' ? Number(stockPounds) : 0;
        const numBaskets = stockBaskets !== undefined && stockBaskets !== null && stockBaskets !== '' ? Number(stockBaskets) : 0;

        if (![numPrice, numUnits, numPounds, numBaskets].every(Number.isFinite) || numPrice < 0 || numUnits < 0 || numPounds < 0 || numBaskets < 0) {
            return res.status(400).json({ error: 'El precio y las existencias iniciales deben ser valores numéricos finitos y no negativos.' });
        }
        if (!Number.isInteger(numUnits) || !Number.isInteger(numBaskets)) {
            return res.status(400).json({ error: 'Las unidades y cestas iniciales deben ser números enteros.' });
        }

        const effectiveId = id || randomUUID();
        const cleanSku = String(sku ?? '').trim();
        if (!cleanSku || cleanSku.length > 50) {
            return res.status(400).json({ error: 'El código SKU del producto es obligatorio (máx. 50 caracteres).' });
        }
        const safePrice = roundPrice(numPrice);
        const safePounds = roundPounds(numPounds);

        try {
            await pool.query(
                'INSERT INTO products (id, sku, description, category, price, stockUnits, stockPounds, stockBaskets) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [effectiveId, cleanSku, String(description || '').trim(), String(category || '').trim(), safePrice, numUnits, safePounds, numBaskets]
            );
            await pool.query(
                "DELETE FROM sync_tombstones WHERE entity_type = 'products' AND entity_id = ?",
                [String(effectiveId)]
            ).catch(() => {});

            let updatedAt = new Date().toISOString();
            try {
                const [tsRows] = await pool.query('SELECT updated_at FROM products WHERE id = ? LIMIT 1', [effectiveId]);
                if (tsRows?.[0]?.updated_at) {
                    updatedAt = tsRows[0].updated_at instanceof Date
                        ? tsRows[0].updated_at.toISOString()
                        : tsRows[0].updated_at;
                }
            } catch {
                // Fallback a timestamp actual si el mock no devuelve filas
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CREATE_PRODUCT',
                module: 'products',
                details: `Creación de producto '${cleanSku}' (${description || ''})`
            });

            res.json({ success: true, id: effectiveId, updated_at: updatedAt });
        } catch (error) {
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: `El código SKU "${cleanSku}" ya existe en el catálogo.` });
            }
            sendApiError(res, error, 'Error al crear producto');
        }
    });

    // Bulk Import / Price Update from Excel (registrado ANTES de /products/:id)
    router.post('/products/bulk-sync', requirePermission('products', 'edit'), async (req, res) => {
        const { items, createIfNotExists = true } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'No se enviaron productos para procesar.' });
        }

        if (createIfNotExists && req.user?.role !== 'admin' && !hasModulePermission(req.user?.permissions, 'products', 'create')) {
            return res.status(403).json({
                error: "Acceso denegado. No tienes permiso 'create' en el módulo 'products' para crear productos nuevos en sincronización masiva."
            });
        }

        for (const item of items) {
            const cleanItemSku = String(item?.sku ?? '').trim();
            if (cleanItemSku.length > 50) {
                return res.status(400).json({ error: `El código SKU '${cleanItemSku.slice(0, 30)}...' excede el límite de 50 caracteres.` });
            }
            if (item?.price !== undefined && item?.price !== null && item?.price !== '') {
                const p = Number(item.price);
                if (!Number.isFinite(p) || p < 0) {
                    return res.status(400).json({ error: `Precio inválido para SKU '${item?.sku || ''}': debe ser un número finito no negativo.` });
                }
            }
        }

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            const normalizedSkus = [...new Set(
                items.map(i => String(i?.sku || '').trim()).filter(Boolean)
            )];
            const existingProducts = [];
            for (let i = 0; i < normalizedSkus.length; i += 500) {
                const chunk = normalizedSkus.slice(i, i + 500);
                const [rows] = await connection.query(
                    'SELECT id, sku, description, price, category FROM products WHERE sku IN (?) FOR UPDATE',
                    [chunk]
                );
                existingProducts.push(...rows);
            }
            const dbMap = new Map(existingProducts.map(p => [String(p.sku || '').trim().toLowerCase(), p]));

            let createdCount = 0;
            let updatedCount = 0;

            for (const item of items) {
                const sku = String(item?.sku || '').trim();
                if (!sku) continue;
                const skuKey = sku.toLowerCase();

                const price = roundPrice(Number(item.price) || 0);
                const desc = item.description ? String(item.description).trim() : '';
                const cat = item.category ? String(item.category).trim() : '';

                if (dbMap.has(skuKey)) {
                    const existing = dbMap.get(skuKey);
                    if (price > 0 || desc || cat) {
                        await connection.query(
                            "UPDATE products SET price = COALESCE(NULLIF(?, 0), price), description = COALESCE(NULLIF(?, ''), description), category = COALESCE(NULLIF(?, ''), category) WHERE id = ?",
                            [price, desc, cat, existing.id]
                        );
                        if (price > 0) existing.price = price;
                        if (desc) existing.description = desc;
                        if (cat) existing.category = cat;
                        updatedCount++;
                    }
                } else if (createIfNotExists) {
                    const newId = randomUUID();
                    const finalDesc = desc || `Producto ${sku}`;
                    const finalCat = cat || 'Preparados';
                    await connection.query(
                        'INSERT INTO products (id, sku, description, category, price, stockUnits, stockPounds, stockBaskets) VALUES (?, ?, ?, ?, ?, 0, 0, 0)',
                        [newId, sku, finalDesc, finalCat, price]
                    );
                    dbMap.set(skuKey, { id: newId, sku, description: finalDesc, category: finalCat, price });
                    createdCount++;
                }
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'BULK_SYNC_PRODUCTS',
                module: 'products',
                details: `Sincronización masiva vía Excel: ${updatedCount} productos actualizados, ${createdCount} productos creados.`,
                connection
            });

            await connection.commit();
            txStarted = false;

            res.json({
                success: true,
                createdCount,
                updatedCount,
                totalProcessed: items.length
            });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: 'Conflicto por código SKU duplicado durante la sincronización masiva.' });
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    router.put('/products/:id', requirePermission('products', 'edit'), async (req, res) => {
        const { id } = req.params;
        const { sku, description, category, price } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        const cleanSku = String(sku ?? '').trim();
        if (!cleanSku || cleanSku.length > 50) {
            return res.status(400).json({ error: 'El código SKU del producto es obligatorio (máx. 50 caracteres).' });
        }
        const cleanDesc = String(description ?? '').trim();
        const cleanCat = String(category ?? '').trim();
        const numPrice = price !== undefined && price !== null && price !== '' ? Number(price) : 0;
        if (!Number.isFinite(numPrice) || numPrice < 0) {
            return res.status(400).json({ error: 'El precio del producto debe ser un valor numérico finito y no negativo.' });
        }
        const safePrice = roundPrice(numPrice);

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            if (req.body?.baseVersion || req.headers?.['x-base-version']) {
                const [existingRows] = await connection.query('SELECT * FROM products WHERE id = ? FOR UPDATE', [id]);
                if (existingRows.length === 0) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(404).json({ error: 'Producto no encontrado.' });
                }
                if (checkEntityVersionConflict(req, existingRows[0])) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(409).json({
                        error: 'El producto fue modificado en el servidor mientras trabajabas sin conexión.',
                        code: 'VERSION_CONFLICT',
                        serverRecord: existingRows[0]
                    });
                }
            }

            // Las existencias físicas (stockUnits, stockPounds, stockBaskets) no pueden modificarse aquí.
            // Se gestionan exclusivamente por /api/movements y /api/inventory-adjustments auditados.
            const [updateResult] = await connection.query(
                'UPDATE products SET sku=?, description=?, category=?, price=? WHERE id=?',
                [cleanSku, cleanDesc, cleanCat, safePrice, id]
            );

            if (!updateResult || Number(updateResult.affectedRows) === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Producto no encontrado.' });
            }

            let updatedAt = new Date().toISOString();
            try {
                const [tsRows] = await connection.query('SELECT updated_at FROM products WHERE id = ? LIMIT 1', [id]);
                if (tsRows?.[0]?.updated_at) {
                    updatedAt = tsRows[0].updated_at instanceof Date
                        ? tsRows[0].updated_at.toISOString()
                        : tsRows[0].updated_at;
                }
            } catch {
                // Fallback a timestamp actual si el mock no devuelve filas
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_PRODUCT',
                module: 'products',
                details: `Actualización de metadatos de producto ID ${id} (SKU: ${sku})`,
                connection
            });

            await connection.commit();
            txStarted = false;

            res.json({ success: true, updated_at: updatedAt });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: `El código SKU "${sku}" ya está asignado a otro producto.` });
            }
            sendApiError(res, error, 'Error al actualizar producto');
        } finally {
            if (connection) connection.release();
        }
    });

    router.delete('/products/:id', requirePermission('products', 'delete'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [rows] = await connection.query('SELECT sku, description FROM products WHERE id=? FOR UPDATE', [req.params.id]);
            const prod = rows[0] || { sku: req.params.id };

            const [delResult] = await connection.query('DELETE FROM products WHERE id=?', [req.params.id]);
            if (delResult && Number(delResult.affectedRows) === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Producto no encontrado.' });
            }
            await recordSyncTombstone('products', req.params.id, actor, connection);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_PRODUCT',
                module: 'products',
                details: `Eliminación de producto SKU '${prod.sku}' (ID ${req.params.id})`,
                connection
            });

            await connection.commit();
            txStarted = false;
            res.json({ success: true });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'ER_ROW_IS_REFERENCED_2' || error.errno === 1451) {
                return res.status(409).json({
                    error: 'No se puede eliminar este producto porque tiene movimientos o ajustes históricos asociados.'
                });
            }
            sendApiError(res, error, 'Error al eliminar producto');
        } finally {
            if (connection) connection.release();
        }
    });

    router.post('/inventory-adjustments', requirePermission('inventory-count', 'create'), async (req, res) => {
        const { productId, stockUnits, stockPounds, stockBaskets, reason, date, effectiveDate: rawEffectiveDate } = req.body || {};
        const countedUnits = Number(stockUnits);
        const rawCountedPounds = Number(stockPounds);
        const countedBaskets = Number(stockBaskets);
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        if (!productId || !reason?.trim()) {
            return res.status(400).json({ error: 'Producto y motivo de ajuste son obligatorios.' });
        }

        if (![countedUnits, rawCountedPounds, countedBaskets].every(Number.isFinite)
            || countedUnits < 0 || rawCountedPounds < 0 || countedBaskets < 0
            || !Number.isInteger(countedUnits) || !Number.isInteger(countedBaskets)) {
            return res.status(400).json({ error: 'Las existencias deben ser valores numéricos válidos y no negativos.' });
        }
        const countedPounds = roundPounds(rawCountedPounds);

        const serverToday = new Date().toLocaleDateString('en-CA', { timeZone: 'America/El_Salvador' });
        const rawDateInput = rawEffectiveDate !== undefined && rawEffectiveDate !== null && String(rawEffectiveDate).trim() !== ''
            ? rawEffectiveDate
            : date;
        const effectiveDate = rawDateInput !== undefined && rawDateInput !== null && String(rawDateInput).trim() !== ''
            ? String(rawDateInput).trim()
            : serverToday;
        if (!isValidStrictDate(effectiveDate)) {
            return res.status(400).json({ error: 'Formato de fecha de ajuste inválido. Use estrictamente YYYY-MM-DD.' });
        }

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            // Verificar bloqueo de cortes cerrados tanto para la fecha real actual del servidor (stock en vivo) como para effectiveDate
            const todayLockError = await checkLockedCuts(connection, serverToday);
            const effectiveLockError = todayLockError || (effectiveDate !== serverToday ? await checkLockedCuts(connection, effectiveDate) : null);
            if (effectiveLockError) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: effectiveLockError });
            }

            const [products] = await connection.query(
                'SELECT * FROM products WHERE id = ? FOR UPDATE',
                [productId]
            );

            if (products.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Producto no encontrado.' });
            }

            const product = products[0];

            // Verificar conflicto de concurrencia optimista si proviene de conteo offline
            if (checkEntityVersionConflict(req, product)) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({
                    error: 'El stock del producto cambió en el servidor mientras realizabas el conteo sin conexión.',
                    code: 'VERSION_CONFLICT',
                    serverRecord: product
                });
            }

            const adjustmentId = randomUUID();

            try {
                await connection.query(
                    `INSERT INTO inventory_adjustments (
                        id, productId, previousUnits, previousPounds, previousBaskets,
                        countedUnits, countedPounds, countedBaskets, reason, auditUser, effectiveDate
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        adjustmentId,
                        productId,
                        product.stockUnits || 0,
                        product.stockPounds || 0,
                        product.stockBaskets || 0,
                        countedUnits,
                        countedPounds,
                        countedBaskets,
                        reason.trim(),
                        actor,
                        effectiveDate
                    ]
                );
            } catch (insertAdjErr) {
                if (insertAdjErr?.code === 'ER_BAD_FIELD_ERROR' || insertAdjErr?.errno === 1054) {
                    await connection.query(
                        `INSERT INTO inventory_adjustments (
                            id, productId, previousUnits, previousPounds, previousBaskets,
                            countedUnits, countedPounds, countedBaskets, reason, auditUser
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [
                            adjustmentId,
                            productId,
                            product.stockUnits || 0,
                            product.stockPounds || 0,
                            product.stockBaskets || 0,
                            countedUnits,
                            countedPounds,
                            countedBaskets,
                            reason.trim(),
                            actor
                        ]
                    );
                } else {
                    throw insertAdjErr;
                }
            }

            await connection.query(
                'UPDATE products SET stockUnits = ?, stockPounds = ?, stockBaskets = ? WHERE id = ?',
                [countedUnits, countedPounds, countedBaskets, productId]
            );

            const [updatedProducts] = await connection.query('SELECT * FROM products WHERE id = ?', [productId]);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'INVENTORY_ADJUSTMENT',
                module: 'inventory-count',
                details: `Ajuste físico de existencias para '${product.sku}' (${product.description || ''}) [${effectiveDate}]. Prev: [${product.stockUnits}u, ${product.stockPounds}lbs, ${product.stockBaskets}can] -> Contado: [${countedUnits}u, ${countedPounds}lbs, ${countedBaskets}can]. Motivo: ${reason.trim()}`,
                connection
            });

            await connection.commit();
            txStarted = false;

            res.json({
                success: true,
                product: updatedProducts[0],
                adjustment: {
                    id: adjustmentId,
                    productId,
                    effectiveDate,
                    previousUnits: Number(product.stockUnits || 0),
                    previousPounds: Number(product.stockPounds || 0),
                    previousBaskets: Number(product.stockBaskets || 0),
                    countedUnits,
                    countedPounds,
                    countedBaskets,
                    reason: reason.trim(),
                    auditUser: actor
                }
            });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    router.get('/inventory-adjustments', requirePermission('inventory-count', 'view'), async (req, res) => {
        try {
            const productId = req.query.productId;
            const parsedLimit = Number.parseInt(req.query.limit, 10);
            const safeLimit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(1, parsedLimit)) : 100;
            const params = [];
            let query = `SELECT ia.*, p.sku, p.description
                FROM inventory_adjustments ia
                JOIN products p ON p.id = ia.productId`;
            if (productId) {
                query += ' WHERE ia.productId = ?';
                params.push(productId);
            }
            query += ' ORDER BY ia.created_at DESC LIMIT ?';
            params.push(safeLimit);
            const [rows] = await pool.query(query, params);
            res.json(rows);
        } catch (error) {
            sendApiError(res, error);
        }
    });
};
