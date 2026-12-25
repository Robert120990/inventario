import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../../server/db.js';
import app from '../../api/index.js';
import { generateToken } from '../../server/middleware/auth.js';
import { registerAuthAndSecurityRoutes } from '../../server/routes/authAndSecurity.js';
import { registerProductRoutes } from '../../server/routes/products.js';
import { registerMovementRoutes } from '../../server/routes/movements.js';
import { registerCutRoutes } from '../../server/routes/cuts.js';
import { registerConfigRoutes } from '../../server/routes/config.js';
import {
    createSafeDnsLookup,
    sanitizeOutgoingEmailHtml,
    getMessageAttachment,
    clearAttachmentCache,
    getAttachmentCacheStats
} from '../../server/services/emailService.js';
import {
    safeReadJson,
    emailApiFetch,
    storeBoundedBytesCache,
    purgeBytesCacheForMessage
} from '../../src/utils/emailSettingsUtils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const findRouteHandler = (router, method, routePath) => {
    const layer = router.stack.find(
        (l) => l.route && l.route.path === routePath && l.route.methods[method.toLowerCase()]
    );
    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
    }
    return layer.route.stack.map((s) => s.handle);
};

const invokeRoute = async (handlers, req) => {
    let statusCode = 200;
    let jsonPayload = null;
    const headers = {};
    const res = {
        statusCode: 200,
        setHeader(k, v) {
            headers[k.toLowerCase()] = v;
        },
        getHeader(k) {
            return headers[k.toLowerCase()];
        },
        status(code) {
            statusCode = code;
            this.statusCode = code;
            return this;
        },
        json(payload) {
            jsonPayload = payload;
            return this;
        },
        send(payload) {
            jsonPayload = payload;
            return this;
        }
    };

    let idx = 0;
    const next = async (err) => {
        if (err) throw err;
        const fn = handlers[idx++];
        if (fn) {
            await fn(req, res, next);
        }
    };
    await next();
    return { statusCode, body: jsonPayload, headers };
};

describe('Blindaje Integral: Seguridad, Congruencia, Fiabilidad de Datos y Caché', () => {
    const origQuery = pool.query;
    const origGetConnection = pool.getConnection;

    afterEach(() => {
        pool.query = origQuery;
        pool.getConnection = origGetConnection;
        clearAttachmentCache();
    });

    it('1. API Global: Cabeceras anti-caché (no-store/nosniff) y 404 JSON limpio en /api/*', async () => {
        pool.query = async (sql) => {
            if (sql.includes('SELECT 1')) return [[{ ok: 1 }]];
            if (sql.includes('FROM users u')) {
                return [[{ id: 1, username: 'admin', role: 'admin', isActive: 1, permissions: null }]];
            }
            if (sql.includes('FROM active_sessions')) {
                return [[{ id: 'sess-1' }]];
            }
            return [[]];
        };

        const prevSkip = process.env.SKIP_RUNTIME_SCHEMA_CHECK;
        process.env.SKIP_RUNTIME_SCHEMA_CHECK = 'true';
        const server = app.listen(0);
        try {
            const { port } = server.address();
            const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
            assert.equal(healthRes.status, 200);
            assert.match(String(healthRes.headers.get('cache-control') || ''), /no-store/);
            assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');

            const token = generateToken({ id: 1, username: 'admin', role: 'admin', sessionId: 'sess-1' });
            const notFoundRes = await fetch(`http://127.0.0.1:${port}/api/endpoint-inexistente`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            assert.equal(notFoundRes.status, 404);
            const notFoundJson = await notFoundRes.json();
            assert.match(String(notFoundJson.error || ''), /Ruta API no encontrada/i);
        } finally {
            server.close();
            if (prevSkip === undefined) delete process.env.SKIP_RUNTIME_SCHEMA_CHECK;
            else process.env.SKIP_RUNTIME_SCHEMA_CHECK = prevSkip;
        }
    });

    it('2. Anti-TOCTOU DNS Rebinding y sanitización XSS avanzada de HTML saliente', async () => {
        const lookupBlocked = createSafeDnsLookup({
            lookup: async () => [{ address: '169.254.169.254', family: 4 }]
        });
        await new Promise((resolve) => {
            lookupBlocked('rebind.attacker.test', {}, (err) => {
                assert.ok(err);
                assert.equal(err.code, 'EACCES');
                resolve();
            });
        });

        const lookupAllowed = createSafeDnsLookup({
            lookup: async () => [{ address: '93.184.216.34', family: 4 }]
        });
        await new Promise((resolve, reject) => {
            lookupAllowed('mail.sipesv.com', {}, (err, address, family) => {
                if (err) return reject(err);
                assert.equal(address, '93.184.216.34');
                assert.equal(family, 4);
                resolve();
            });
        });

        const dirtyHtml = `
            <div style="font-size: 18px; color: #0f172a;">Hola</div>
            <svg onload="alert(1)"><circle cx="5" cy="5" r="4"/></svg>
            <math><mtext>xss</mtext></math>
            <p style="background: url(javascript:alert(1));"> Peligroso </p>
            <p style="@import url('https://evil.test/x.css');"> Import </p>
            <a href="data:text/html;base64,PHNjcmlwdD4=">Click</a>
        `;
        const clean = sanitizeOutgoingEmailHtml(dirtyHtml);
        assert.ok(clean.includes('font-size: 18px'));
        assert.ok(!/<svg/i.test(clean));
        assert.ok(!/<math/i.test(clean));
        assert.ok(!/javascript:/i.test(clean));
        assert.ok(!/@import/i.test(clean));
        assert.ok(!/data:text\/html/i.test(clean));
    });

    it('3. Caché servidor de adjuntos: límite combinado de 24 MB (LRU) y purga selectiva por usuario/mensaje', async () => {
        clearAttachmentCache();

        const buildFakeImapWithPayload = (sizeMb, filename) => {
            const rawContent = Buffer.alloc(sizeMb * 1024 * 1024, 0x41).toString('base64');
            const mime = [
                'From: remitente@sipesv.com',
                'To: destino@sipesv.com',
                'Subject: Prueba Cache',
                'MIME-Version: 1.0',
                'Content-Type: multipart/mixed; boundary="B1"',
                '',
                '--B1',
                'Content-Type: text/plain; charset="utf-8"',
                '',
                'Adjunto grande',
                '--B1',
                `Content-Type: application/pdf; name="${filename}"`,
                `Content-Disposition: attachment; filename="${filename}"`,
                'Content-Transfer-Encoding: base64',
                '',
                rawContent,
                '--B1--'
            ].join('\r\n');

            return class FakeImap {
                async connect() {}
                async getMailboxLock() { return { release() {} }; }
                async download() {
                    return {
                        content: (async function* () {
                            yield Buffer.from(mime, 'utf8');
                        })()
                    };
                }
                async logout() {}
            };
        };

        const lookupOk = async () => [{ address: '93.184.216.34', family: 4 }];

        // Usuario 10 descarga un PDF de 14 MB -> entra en caché
        await getMessageAttachment(
            { userId: 10, email: 'u10@sipesv.com', password: 'x', imap_host: 'mail.sipesv.com' },
            'INBOX',
            101,
            0,
            { ImapFlow: buildFakeImapWithPayload(14, 'uno.pdf'), lookup: lookupOk, enableCache: true }
        );
        let stats = getAttachmentCacheStats();
        assert.equal(stats.entries, 1);
        assert.ok(stats.totalBytes <= stats.maxTotalBytes);

        // Usuario 20 descarga otro PDF de 14 MB -> 14 + 14 = 28 MB > 24 MB => expulsa el más antiguo (LRU)
        await getMessageAttachment(
            { userId: 20, email: 'u20@sipesv.com', password: 'x', imap_host: 'mail.sipesv.com' },
            'INBOX',
            202,
            0,
            { ImapFlow: buildFakeImapWithPayload(14, 'dos.pdf'), lookup: lookupOk, enableCache: true }
        );
        stats = getAttachmentCacheStats();
        assert.equal(stats.entries, 1, 'Debe expulsar la entrada antigua para no superar el tope de 24 MB en RAM');
        assert.ok(stats.totalBytes <= 24 * 1024 * 1024);

        // Purga aislada: limpiar usuario 99 no afecta al usuario 20
        assert.equal(clearAttachmentCache(99), 0);
        assert.equal(getAttachmentCacheStats().entries, 1);

        // Purga exacta de usuario 20 al desconectar/eliminar/logout
        assert.equal(clearAttachmentCache(20), 1);
        assert.equal(getAttachmentCacheStats().entries, 0);
    });

    it('4. Congruencia Usuario <-> Correo: bloquea username que suplanta correo ajeno y limpia user_email_accounts al desasignar correo', async () => {
        const router = express.Router();
        registerAuthAndSecurityRoutes(router, {
            authLimiter: (_req, _res, next) => next(),
            bcrypt: { hash: async (v) => `hashed:${v}`, compare: async () => true }
        });

        const postUserHandlers = findRouteHandler(router, 'post', '/users');
        const putUserHandlers = findRouteHandler(router, 'put', '/users/:id');

        const executedQueries = [];
        pool.query = async (sql, params = []) => {
            executedQueries.push({ sql, params });
            if (sql.includes('FROM users WHERE (LOWER(email)')) {
                const candidate = String(params[0] || '').toLowerCase();
                if (candidate === 'raul.sosa@sipesv.com') {
                    return [[{ id: 1, username: 'rsosa', email: 'raul.sosa@sipesv.com' }]];
                }
                return [[]];
            }
            if (sql.includes('FROM user_email_accounts WHERE LOWER(email)')) {
                return [[]];
            }
            if (sql.includes('SELECT id, username, role, isActive FROM users WHERE id = ?')) {
                return [[{ id: 5, username: 'bodega1', role: 'user', isActive: 1 }]];
            }
            return [{ insertId: 99, affectedRows: 1 }];
        };

        // Caso A: Intentar crear un usuario cuyo username es el correo asignado de otro usuario
        const spoofRes = await invokeRoute(postUserHandlers, {
            user: { id: 1, username: 'admin', role: 'admin' },
            body: {
                username: 'raul.sosa@sipesv.com',
                password: 'PasswordSegura123',
                role: 'user'
            }
        });
        assert.equal(spoofRes.statusCode, 409);
        assert.match(String(spoofRes.body?.error || ''), /coincide con el correo asignado/i);

        // Caso B: Desasignar correo (email: '') de un usuario limpia user_email_accounts para evitar fallback fantasma
        executedQueries.length = 0;
        const clearEmailRes = await invokeRoute(putUserHandlers, {
            user: { id: 1, username: 'admin', role: 'admin' },
            params: { id: '5' },
            body: {
                username: 'bodega1',
                email: '',
                role: 'user',
                isActive: 1
            }
        });
        assert.equal(clearEmailRes.statusCode, 200);
        assert.ok(
            executedQueries.some((q) => q.sql.includes('DELETE FROM user_email_accounts WHERE userId = ?')),
            'Desasignar el correo del usuario debe limpiar user_email_accounts para mantener congruencia 1:1'
        );
    });

    it('5. Fiabilidad de Datos: validaciones SKU vacío, redondeo DECIMAL(15,3) en libras, fechas de cortes y unit_type en categorías', async () => {
        const router = express.Router();
        registerProductRoutes(router);
        registerMovementRoutes(router);
        registerCutRoutes(router);
        registerConfigRoutes(router);

        const adminUser = { id: 1, username: 'admin', role: 'admin' };

        // 5a. Producto con SKU vacío -> 400
        const postProd = findRouteHandler(router, 'post', '/products');
        const emptySkuRes = await invokeRoute(postProd, {
            user: adminUser,
            body: { sku: '   ', description: 'Sin SKU', price: 10 }
        });
        assert.equal(emptySkuRes.statusCode, 400);

        // 5b. Redondeo limpio de libras (0.1 + 0.2 = 0.30000000000000004 -> 0.3) en movimientos
        let capturedUpdateSql = '';
        let capturedUpdateParams = [];
        pool.getConnection = async () => ({
            async beginTransaction() {},
            async commit() {},
            async rollback() {},
            release() {},
            async query(sql, params = []) {
                if (sql.includes('FROM daily_cuts') || sql.includes('FROM insurance_cuts')) return [[]];
                if (sql.includes('SELECT id, sku, description, stockUnits')) {
                    return [[{ id: 'p1', sku: 'SKU-1', description: 'Pollo', stockUnits: 10, stockPounds: 100, stockBaskets: 1 }]];
                }
                if (sql.includes('UPDATE products SET stockUnits')) {
                    capturedUpdateSql = sql;
                    capturedUpdateParams = params;
                }
                return [{ affectedRows: 1 }];
            }
        });
        const postMov = findRouteHandler(router, 'post', '/movements');
        const movRes = await invokeRoute(postMov, {
            user: adminUser,
            body: {
                id: 'mov-precision-1',
                type: 'in',
                date: '2026-12-24',
                items: [{ productId: 'p1', qtyUnits: 1, qtyPounds: 0.1 + 0.2, qtyBaskets: 0 }]
            }
        });
        assert.equal(movRes.statusCode, 200);
        assert.match(capturedUpdateSql, /ROUND\((?:COALESCE\(stockPounds, 0\)|stockPounds) \+ \?, 3\)/);
        assert.equal(capturedUpdateParams[1], 0.3);

        // 5c. Corte diario rechaza fechas invertidas (startDate > endDate) y usa cliente congruente por defecto
        const postDailyCut = findRouteHandler(router, 'post', '/daily-cuts');
        const invertedCutRes = await invokeRoute(postDailyCut, {
            user: adminUser,
            body: { startDate: '2026-12-25', endDate: '2026-12-20' }
        });
        assert.equal(invertedCutRes.statusCode, 400);

        pool.query = async () => [{ affectedRows: 1 }];
        const validCutRes = await invokeRoute(postDailyCut, {
            user: adminUser,
            body: { startDate: '2026-12-16', endDate: '2026-12-22' }
        });
        assert.equal(validCutRes.statusCode, 201);
        assert.equal(validCutRes.body?.clientName, 'Avícola Salvadoreña S.A. DE C.V.');

        // 5d. Corte de seguro rechaza tasa negativa
        const postInsCut = findRouteHandler(router, 'post', '/insurance-cuts');
        const badRateRes = await invokeRoute(postInsCut, {
            user: adminUser,
            body: { cutoffDate: '2026-12-31', premiumRate: -0.5 }
        });
        assert.equal(badRateRes.statusCode, 400);

        // 5e. Categorías validan ENUM unit_type y Settings valida nombre no vacío
        const postCat = findRouteHandler(router, 'post', '/config/categories');
        const badUnitRes = await invokeRoute(postCat, {
            user: adminUser,
            body: { name: 'Congelados Test', unit_type: 'kilograms_invalid' }
        });
        assert.equal(badUnitRes.statusCode, 400);

        const postSettings = findRouteHandler(router, 'post', '/settings');
        const badSettingsRes = await invokeRoute(postSettings, {
            user: adminUser,
            body: { name: '   ', logo: null }
        });
        assert.equal(badSettingsRes.statusCode, 400);
    });

    it('6. Frontend & SW: safeReadJson ante HTML 413/502, emailApiFetch 401 auto-logout, caché LRU 24 MB y guard MIME en sw.js', async () => {
        // 6a. safeReadJson no lanza SyntaxError cuando recibe HTML de proxy (413 / 502)
        const html413Res = {
            ok: false,
            status: 413,
            text: async () => '<html><body>413 Request Entity Too Large</body></html>'
        };
        const parsed413 = await safeReadJson(html413Res);
        assert.equal(parsed413._nonJson, true);
        assert.match(parsed413.error, /excede el límite permitido/i);

        // 6b. emailApiFetch inyecta no-store y dispara evento auth:unauthorized en 401
        let unauthorizedFired = false;
        const origWindow = globalThis.window;
        const origCustomEvent = globalThis.CustomEvent;
        globalThis.CustomEvent = class FakeCustomEvent {
            constructor(type) { this.type = type; }
        };
        globalThis.window = {
            dispatchEvent(ev) {
                if (ev?.type === 'auth:unauthorized') unauthorizedFired = true;
            }
        };
        try {
            let capturedOpts = null;
            await emailApiFetch('/api/email/config', {
                fetchImpl: async (_url, opts) => {
                    capturedOpts = opts;
                    return { status: 401, ok: false };
                }
            });
            assert.equal(capturedOpts.cache, 'no-store');
            assert.equal(unauthorizedFired, true);
        } finally {
            globalThis.window = origWindow;
            globalThis.CustomEvent = origCustomEvent;
        }

        // 6c. storeBoundedBytesCache respeta presupuesto de bytes y purgeBytesCacheForMessage limpia por UID
        const clientCache = new Map();
        storeBoundedBytesCache(clientCache, 'INBOX::10::0::a.bin', new Uint8Array(600), { maxTotalBytes: 1000 });
        storeBoundedBytesCache(clientCache, 'INBOX::11::0::b.bin', new Uint8Array(600), { maxTotalBytes: 1000 });
        assert.equal(clientCache.size, 1);
        assert.equal(clientCache.has('INBOX::11::0::b.bin'), true);
        assert.equal(purgeBytesCacheForMessage(clientCache, 'INBOX', 11), 1);
        assert.equal(clientCache.size, 0);

        // 6d. Service Worker conserva inventario-shell-v5-ondemand y protege contra envenenamiento HTML de chunks JS/CSS
        const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
        assert.match(swSrc, /inventario-shell-v5-ondemand/);
        assert.match(swSrc, /isValidStaticAssetResponse/);
        assert.match(swSrc, /CLEAR_RUNTIME_CACHE/);

        // 6e. Visualización móvil del correo: patrón Master-Detail (oculta bandeja al abrir correo), viewport en srcDoc y modo pantalla completa
        const emailClientSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/EmailClient.jsx'), 'utf8');
        const indexCssSrc = fs.readFileSync(path.join(ROOT, 'src/index.css'), 'utf8');
        assert.match(emailClientSrc, /mobile-reading-open/);
        assert.match(emailClientSrc, /email-reader-pane/);
        assert.match(emailClientSrc, /name="viewport"/);
        assert.match(emailClientSrc, /isFullscreenReader/);
        assert.match(emailClientSrc, /detailError/);
        assert.match(indexCssSrc, /@media \(max-width: 900px\)[\s\S]*\.email-card\.has-open-email \.email-list-pane[\s\S]*display:\s*none\s*!important/);
        assert.match(indexCssSrc, /\.email-reader-pane\.is-fullscreen/);
    });
});
