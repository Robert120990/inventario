import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import pool, { ensureSchema } from '../server/db.js';
import { createRequire } from 'node:module';
import { verifyToken } from '../server/middleware/auth.js';
import { requirePermission, requireAdmin } from '../server/middleware/permissions.js';
import {
    DEFAULT_CONTRACT_RATES,
    ensureTableColumns,
    checkEntityVersionConflict,
    extractClientIp,
    isAllowedCorsOrigin,
    isValidSettingsLogo,
    formatSqlDateOnly,
    formatDailyCutRow,
    maybePruneSyncTables,
    safeJsonParse,
    sendApiError
} from '../server/utils/helpers.js';
import { registerBootstrapRoutes } from '../server/routes/bootstrap.js';
import { registerProductRoutes } from '../server/routes/products.js';
import { registerMovementRoutes } from '../server/routes/movements.js';
import { registerAuthAndSecurityRoutes } from '../server/routes/authAndSecurity.js';
import { registerConfigRoutes } from '../server/routes/config.js';
import { registerCutRoutes } from '../server/routes/cuts.js';
import { registerBillingRoutes } from '../server/routes/billing.js';
import { registerSystemRoutes } from '../server/routes/system.js';
import { registerEmailRoutes } from '../server/routes/email.js';

const _require = createRequire(import.meta.url);
const bcrypt = (() => {
    try { return _require('bcryptjs'); } catch { return _require('bcrypt'); }
})();

const app = express();
app.set('trust proxy', 1);
const router = express.Router();

// 1. Cabeceras HTTP de seguridad con Helmet
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
}));

// 2. Compresión HTTP Gzip/Deflate
app.use(compression());

// 3. CORS endurecido para desarrollo local, orígenes autorizados y dominios propios en Vercel
app.use(cors({
    origin: (origin, callback) => {
        if (isAllowedCorsOrigin(origin)) {
            return callback(null, true);
        }
        const corsErr = new Error('Bloqueado por política CORS');
        corsErr.status = 403;
        return callback(corsErr);
    },
    exposedHeaders: [
        'X-Attachment-Total-Bytes',
        'X-Attachment-Offset',
        'X-Attachment-Filename',
        'X-Attachment-Content-Type',
        'X-Total-Count'
    ],
    credentials: true
}));

// 3b. Límite JSON de 2MB global y 18MB únicamente para restauración de respaldos, logotipo en settings y envío de correos con adjuntos
const defaultJsonParser = express.json({ limit: '2mb' });
const largeJsonParser = express.json({ limit: '18mb' });
app.use((req, res, next) => {
    if (req.path === '/api/system/restore' || req.path === '/api/settings' || req.path === '/api/email/send') {
        return largeJsonParser(req, res, next);
    }
    return defaultJsonParser(req, res, next);
});

// 4. Rate Limiting: protección contra fuerza bruta y DoS
export const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutos
    max: 15, // máx 15 intentos fallidos
    message: { error: 'Demasiados intentos fallidos de inicio de sesión. Por favor intenta de nuevo en 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true
});

export const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 2000, // 2000 peticiones cada 15 min por IP
    message: { error: 'Límite de solicitudes excedido. Por favor intenta más tarde.' },
    standardHeaders: true,
    legacyHeaders: false
});

// Initialize Schema once per cold start - safely without concurrent DDL races
let isInitialized = false;
let initPromise = null;

const initializeApp = async () => {
    if (isInitialized) return;
    if (process.env.SKIP_RUNTIME_SCHEMA_CHECK === 'true') {
        isInitialized = true;
        return;
    }
    if (!initPromise) {
        // Mantener initPromise vivo hasta liquidarse para evitar DDL concurrente duplicado tras timeout de 6s
        initPromise = (async () => {
            try {
                await ensureSchema();
                const colsOk = await ensureTableColumns();
                if (colsOk !== false) {
                    isInitialized = true;
                } else {
                    initPromise = null;
                }
            } catch (err) {
                initPromise = null;
                console.warn('[Backend] Schema initialization warning:', err.message);
            }
        })();
    }
    let timer;
    try {
        await Promise.race([
            initPromise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Init timeout')), 6000);
            })
        ]);
    } catch (err) {
        console.warn('[Backend] Schema initialization warning:', err.message);
    } finally {
        if (timer) clearTimeout(timer);
    }
};

app.use(async (req, res, next) => {
    if (!isInitialized) {
        await initializeApp();
    }
    next();
});

const computeRequestHash = (body) => {
    try {
        return crypto.createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');
    } catch {
        return null;
    }
};

const respondExistingIdempotencyKey = (row, req, res, method, endpoint, requestHash = null) => {
    if (String(row.user_id) !== String(req.user.id)) {
        return res.status(403).json({
            error: 'El identificador de operación pertenece a otro usuario.',
            code: 'USER_MISMATCH'
        });
    }
    if (
        (row.method && String(row.method).toUpperCase() !== method) ||
        (row.endpoint && String(row.endpoint) !== endpoint)
    ) {
        return res.status(409).json({
            error: 'La llave de idempotencia ya fue utilizada en otro endpoint o método HTTP.',
            code: 'IDEMPOTENCY_CONFLICT'
        });
    }
    if (row.request_hash && requestHash && String(row.request_hash) !== String(requestHash)) {
        return res.status(409).json({
            error: 'La clave de idempotencia ya fue utilizada con datos diferentes.',
            code: 'IDEMPOTENCY_PAYLOAD_MISMATCH'
        });
    }
    if (Number(row.status_code) === 0) {
        return res.status(409).json({
            error: 'Esta operación ya se encuentra en procesamiento. Intenta nuevamente en unos segundos.',
            code: 'IDEMPOTENCY_IN_PROGRESS'
        });
    }
    const parsed = safeJsonParse(row.response_body, { success: true });
    return res.status(row.status_code || 200).json({
        ...(typeof parsed === 'object' && parsed !== null ? parsed : { success: true }),
        idempotentReplay: true
    });
};

// Middleware de Idempotencia Server-Side con reserva atómica, reloj MySQL y validación de hash de payload
export const idempotencyMiddleware = async (req, res, next) => {
    const method = String(req.method || '').toUpperCase();
    if (!['POST', 'PUT', 'DELETE'].includes(method)) {
        return next();
    }

    const opUserId = req.headers?.['x-operation-user-id'] ?? req.body?.operationUserId;
    if (opUserId !== undefined && opUserId !== null && opUserId !== '' && req.user?.id !== undefined && String(opUserId) !== String(req.user.id)) {
        return res.status(403).json({
            error: 'Esta operación offline pertenece a otra cuenta de usuario y solo esa cuenta puede sincronizarla.',
            code: 'USER_MISMATCH'
        });
    }

    const rawKey = req.headers?.['x-idempotency-key'] || req.body?.idempotencyKey;
    if (!rawKey || !req.user?.id) {
        return next();
    }

    const idempKey = String(rawKey).trim().slice(0, 100);
    if (!idempKey) {
        return next();
    }

    const endpoint = String(req.originalUrl || req.url || req.path || '').slice(0, 255);
    const requestHash = computeRequestHash(req.body);
    let reservedInDb = false;

    const reserveKeyInDb = async () => {
        try {
            return await pool.query(
                'INSERT INTO idempotency_keys (idempotency_key, user_id, method, endpoint, status_code, response_body, request_hash) VALUES (?, ?, ?, ?, 0, NULL, ?)',
                [idempKey, req.user.id, method, endpoint, requestHash]
            );
        } catch (err) {
            if (err?.code === 'ER_BAD_FIELD_ERROR' || err?.errno === 1054) {
                return await pool.query(
                    'INSERT INTO idempotency_keys (idempotency_key, user_id, method, endpoint, status_code, response_body) VALUES (?, ?, ?, ?, 0, NULL)',
                    [idempKey, req.user.id, method, endpoint]
                );
            }
            throw err;
        }
    };

    const selectExistingKey = async () => {
        try {
            return await pool.query(
                'SELECT user_id, method, endpoint, status_code, response_body, request_hash, created_at FROM idempotency_keys WHERE idempotency_key = ? LIMIT 1',
                [idempKey]
            );
        } catch (err) {
            if (err?.code === 'ER_BAD_FIELD_ERROR' || err?.errno === 1054) {
                return await pool.query(
                    'SELECT user_id, method, endpoint, status_code, response_body, created_at FROM idempotency_keys WHERE idempotency_key = ? LIMIT 1',
                    [idempKey]
                );
            }
            throw err;
        }
    };

    try {
        const [insertRes] = await reserveKeyInDb();
        if (insertRes && Number(insertRes.affectedRows) === 1) {
            reservedInDb = true;
        }
    } catch (insertErr) {
        if (insertErr?.code === 'ER_DUP_ENTRY' || insertErr?.errno === 1062) {
            try {
                const [rows] = await selectExistingKey();
                if (rows && rows.length > 0) {
                    const existingRow = rows[0];
                    const isSameRequest =
                        String(existingRow.user_id) === String(req.user.id) &&
                        (!existingRow.method || String(existingRow.method).toUpperCase() === method) &&
                        (!existingRow.endpoint || String(existingRow.endpoint) === endpoint) &&
                        (!existingRow.request_hash || !requestHash || String(existingRow.request_hash) === String(requestHash));

                    if (Number(existingRow.status_code) === 0 && isSameRequest) {
                        // Liberación atómica usando reloj del servidor MySQL (sin desfase de reloj JS)
                        const [delRes] = await pool.query(
                            'DELETE FROM idempotency_keys WHERE idempotency_key = ? AND user_id = ? AND status_code = 0 AND created_at < DATE_SUB(NOW(), INTERVAL 2 MINUTE)',
                            [idempKey, req.user.id]
                        );
                        if (delRes && Number(delRes.affectedRows) === 1) {
                            const [reInsert] = await reserveKeyInDb();
                            if (reInsert && Number(reInsert.affectedRows) === 1) {
                                reservedInDb = true;
                            }
                        } else {
                            return respondExistingIdempotencyKey(existingRow, req, res, method, endpoint, requestHash);
                        }
                    } else {
                        return respondExistingIdempotencyKey(existingRow, req, res, method, endpoint, requestHash);
                    }
                }
            } catch {
                // Continuar si no se pudo leer la fila duplicada
            }
            if (!reservedInDb) {
                return res.status(409).json({
                    error: 'Operación duplicada detectada en procesamiento.',
                    code: 'IDEMPOTENCY_IN_PROGRESS'
                });
            }
        }
        // Si la tabla aún no existe o el entorno de pruebas usa un mock sin INSERT, continuar con SELECT de respaldo
    }

    if (!reservedInDb) {
        try {
            const [rows] = await selectExistingKey();
            if (rows && rows.length > 0) {
                return respondExistingIdempotencyKey(rows[0], req, res, method, endpoint, requestHash);
            }
        } catch {
            // Si la tabla aún no existe o el mock no la contempla, continuar normalmente
        }
    }

    if (typeof res.status === 'function') {
        const origStatus = res.status.bind(res);
        res.status = (code) => {
            res.statusCode = code;
            return origStatus(code);
        };
    }

    const origJson = res.json.bind(res);
    if (reservedInDb) {
        let finalized = false;
        const releasePendingReservation = () => {
            if (!finalized) {
                finalized = true;
                pool.query(
                    'DELETE FROM idempotency_keys WHERE idempotency_key = ? AND user_id = ? AND status_code = 0',
                    [idempKey, req.user.id]
                ).catch(() => {});
            }
        };
        if (typeof res.on === 'function') {
            // Solo liberar al terminar la respuesta sin res.json() (no en 'close' prematuro de cliente móvil mientras la transacción aún ejecuta)
            res.on('finish', releasePendingReservation);
        }

        res.json = (body) => {
            finalized = true;
            const statusCode = res.statusCode || 200;
            const persistAndRespond = async () => {
                try {
                    if (statusCode >= 200 && statusCode < 300) {
                        try {
                            await pool.query(
                                `INSERT INTO idempotency_keys (idempotency_key, user_id, method, endpoint, status_code, response_body, request_hash)
                                 VALUES (?, ?, ?, ?, ?, ?, ?)
                                 ON DUPLICATE KEY UPDATE status_code = VALUES(status_code), response_body = VALUES(response_body), request_hash = COALESCE(request_hash, VALUES(request_hash))`,
                                [idempKey, req.user.id, method, endpoint, statusCode, JSON.stringify(body ?? { success: true }), requestHash]
                            );
                        } catch (upsertErr) {
                            if (upsertErr?.code === 'ER_BAD_FIELD_ERROR' || upsertErr?.errno === 1054) {
                                await pool.query(
                                    `INSERT INTO idempotency_keys (idempotency_key, user_id, method, endpoint, status_code, response_body)
                                     VALUES (?, ?, ?, ?, ?, ?)
                                     ON DUPLICATE KEY UPDATE status_code = VALUES(status_code), response_body = VALUES(response_body)`,
                                    [idempKey, req.user.id, method, endpoint, statusCode, JSON.stringify(body ?? { success: true })]
                                );
                            }
                        }
                    } else {
                        await pool.query(
                            'DELETE FROM idempotency_keys WHERE idempotency_key = ? AND user_id = ? AND status_code = 0',
                            [idempKey, req.user.id]
                        );
                    }
                } catch {
                    // No bloquear respuesta si falla actualización de idempotencia
                }
                try {
                    return origJson(body);
                } catch (sendErr) {
                    console.error('[Idempotency] Error al enviar respuesta JSON:', sendErr?.message || sendErr);
                    return res;
                }
            };
            return persistAndRespond();
        };
    } else {
        res.json = (body) => {
            const statusCode = res.statusCode || 200;
            if (statusCode >= 200 && statusCode < 300) {
                pool.query(
                    'INSERT IGNORE INTO idempotency_keys (idempotency_key, user_id, method, endpoint, status_code, response_body, request_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
                    [idempKey, req.user.id, method, endpoint, statusCode, JSON.stringify(body ?? { success: true }), requestHash]
                ).catch(() => {});
            }
            return origJson(body);
        };
    }

    return next();
};

router.use(idempotencyMiddleware);

// Registrar todas las rutas planas sobre `router`
registerBootstrapRoutes(router);
registerProductRoutes(router);
registerMovementRoutes(router);
registerAuthAndSecurityRoutes(router, { authLimiter, bcrypt });
registerConfigRoutes(router);
registerCutRoutes(router);
registerBillingRoutes(router);
registerSystemRoutes(router);
registerEmailRoutes(router);

// Mount router under /api with strict anti-cache & nosniff headers
app.use('/api', (req, res, next) => {
    if (!res.getHeader('Cache-Control')) {
        res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
}, apiLimiter, (req, res, next) => {
    // Rutas públicas que no requieren token
    const publicRoutes = ['/health', '/auth/login', '/version'];
    if (publicRoutes.includes(req.path)) {
        return next();
    }
    // Proteger todas las demás rutas con verificación de token y sesión activa
    verifyToken(req, res, next);
}, router, (_req, res) => {
    res.status(404).json({ error: 'Ruta API no encontrada.' });
});

// Middleware centralizado de manejo de errores (respeta códigos HTTP 4xx reales y sanitiza 5xx en producción)
app.use((err, req, res, _next) => {
    if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
        return res.status(413).json({ error: 'El tamaño de la solicitud excede el límite permitido.' });
    }
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
        return res.status(400).json({ error: 'Cuerpo JSON malformado.' });
    }
    const status = Number.isInteger(err?.status)
        ? err.status
        : (Number.isInteger(err?.statusCode) ? err.statusCode : 500);
    sendApiError(res, err, 'Error interno en el servidor', status);
});

export {
    requirePermission,
    requireAdmin,
    DEFAULT_CONTRACT_RATES,
    ensureTableColumns,
    checkEntityVersionConflict,
    extractClientIp,
    isAllowedCorsOrigin,
    isValidSettingsLogo,
    formatSqlDateOnly,
    formatDailyCutRow,
    maybePruneSyncTables,
    safeJsonParse
};

// Export for Vercel
export default app;

// Standalone execution for local development
const isDirectRun = import.meta.url.startsWith('file:') &&
    (process.argv[1] && (process.argv[1].endsWith('index.js') || process.argv[1].endsWith('api\\index.js')));

const isTestRun = process.env.NODE_ENV === 'test' || process.execArgv.includes('--test') || process.argv.some(a => a.includes('.test.js'));
if (!process.env.VERCEL && isDirectRun && !isTestRun) {
    const PORT = process.env.PORT || 3001;
    const server = app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
    });
    let shuttingDown = false;
    const gracefulShutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[Backend] ${signal} recibido. Cerrando servidor HTTP y pool MySQL...`);
        const forceExitTimer = setTimeout(() => {
            console.error('[Backend] Tiempo de cierre agotado, forzando salida.');
            process.exit(1);
        }, 10000);
        forceExitTimer.unref?.();
        server.close(async () => {
            try {
                await pool.end();
            } catch (err) {
                console.error('[Backend] Error cerrando pool MySQL:', err?.message || err);
            } finally {
                clearTimeout(forceExitTimer);
                process.exit(0);
            }
        });
    };
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}
