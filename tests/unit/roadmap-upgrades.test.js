import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../../server/db.js';
import {
    fetchFolderMessagesPage,
    bulkUpdateMessages,
    clearAttachmentCache
} from '../../server/services/emailService.js';
import { registerAuthAndSecurityRoutes } from '../../server/routes/authAndSecurity.js';
import {
    resolveInlineCidImages,
    uint8ArrayToBase64,
    saveEmailDraft,
    loadEmailDraft,
    clearEmailDraft
} from '../../src/utils/emailSettingsUtils.js';
import { parseEmailToMovementDraft } from '../../src/utils/emailToMovementParser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const findRouteHandler = (router, method, routePath) => {
    const layer = router.stack.find(
        (l) => l.route && l.route.path === routePath && l.route.methods[method.toLowerCase()]
    );
    if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
    return layer.route.stack.map((s) => s.handle);
};

const invokeRoute = (handlers, rawReq) => new Promise((resolve, reject) => {
    const req = {
        ip: '127.0.0.1',
        headers: {},
        app: { get: () => false },
        ...rawReq
    };
    let statusCode = 200;
    let settled = false;
    const finish = (body) => {
        if (settled) return;
        settled = true;
        resolve({ statusCode, body });
    };
    const res = {
        statusCode: 200,
        headersSent: false,
        setHeader() {},
        getHeader() { return undefined; },
        status(code) { statusCode = code; this.statusCode = code; return this; },
        json(payload) { this.headersSent = true; finish(payload); return this; },
        send(payload) { this.headersSent = true; finish(payload); return this; }
    };
    let idx = 0;
    const next = (err) => {
        if (err) {
            if (!settled) { settled = true; reject(err); }
            return;
        }
        const fn = handlers[idx++];
        if (!fn) {
            finish(null);
            return;
        }
        try {
            const ret = fn(req, res, next);
            if (ret && typeof ret.then === 'function') {
                ret.catch((e) => {
                    if (!settled) { settled = true; reject(e); }
                });
            }
        } catch (e) {
            if (!settled) { settled = true; reject(e); }
        }
    };
    next();
});

describe('Mejoras de los 4 Bloques: Correo Avanzado, Correo→Movimiento, Mi Perfil y Paginación', () => {
    const origQuery = pool.query;

    afterEach(() => {
        pool.query = origQuery;
        clearAttachmentCache();
    });

    it('Bloque 1a: fetchFolderMessagesPage soporta paginación real (offset/hasMore) y búsqueda en servidor IMAP', async () => {
        const fakeMessages = Array.from({ length: 60 }, (_, idx) => {
            const n = idx + 1;
            return {
                seq: n,
                uid: 1000 + n,
                size: 2048,
                flags: new Set(n % 2 === 0 ? ['\\Seen'] : []),
                bodyStructure: { disposition: n === 60 ? 'attachment' : 'inline' },
                envelope: {
                    subject: n === 12 ? 'INGRESO DE CONTENEDOR N° 6174' : `Correo #${n}`,
                    from: [{ name: 'Almacen', address: 'almacenamiento@sipesv.com' }],
                    to: [{ name: 'Raul', address: 'raul.sosa@sipesv.com' }],
                    cc: [],
                    bcc: [],
                    date: new Date(2026, 11, 1, 8, n)
                }
            };
        });

        let searchCalledWith = null;
        class FakeImap {
            constructor() {
                this.mailbox = { exists: fakeMessages.length };
            }
            async connect() {}
            async getMailboxLock() { return { release() {} }; }
            async search(criteria) {
                searchCalledWith = criteria;
                return [1012, 1055];
            }
            async *fetch(range, _opts, extra) {
                if (extra?.uid && Array.isArray(range)) {
                    for (const uid of range) {
                        const found = fakeMessages.find((m) => m.uid === uid);
                        if (found) yield found;
                    }
                    return;
                }
                const [s, e] = String(range).split(':').map(Number);
                for (let i = s; i <= e; i += 1) {
                    yield fakeMessages[i - 1];
                }
            }
            async logout() {}
        }

        const lookupOk = async () => [{ address: '93.184.216.34', family: 4 }];
        const cfg = { email: 'raul.sosa@sipesv.com', password: 'pw', imap_host: 'mail.sipesv.com' };

        // Página 1 (más recientes: 60..36)
        const page1 = await fetchFolderMessagesPage(cfg, 'INBOX', { limit: 25, offset: 0 }, { ImapFlow: FakeImap, lookup: lookupOk });
        assert.equal(page1.messages.length, 25);
        assert.equal(page1.total, 60);
        assert.equal(page1.hasMore, true);
        assert.equal(page1.nextOffset, 25);
        assert.equal(page1.messages[0].uid, 1060);
        assert.equal(page1.messages[24].uid, 1036);

        // Página 2 (offset 25: 35..11)
        const page2 = await fetchFolderMessagesPage(cfg, 'INBOX', { limit: 25, offset: 25 }, { ImapFlow: FakeImap, lookup: lookupOk });
        assert.equal(page2.messages.length, 25);
        assert.equal(page2.hasMore, true);
        assert.equal(page2.messages[0].uid, 1035);

        // Búsqueda en servidor IMAP con filtro de no leídos
        const searchPage = await fetchFolderMessagesPage(
            cfg,
            'INBOX',
            { limit: 25, offset: 0, search: '6174', unreadOnly: true },
            { ImapFlow: FakeImap, lookup: lookupOk }
        );
        assert.equal(searchPage.serverFiltered, true);
        assert.equal(searchPage.total, 2);
        assert.equal(searchPage.messages[0].uid, 1055);
        assert.equal(searchPage.messages[1].uid, 1012);
        assert.equal(searchCalledWith.seen, false);
    });

    it('Bloque 1b: bulkUpdateMessages ejecuta marcado/eliminado masivo y rechaza acciones inválidas', async () => {
        const actionsLog = [];
        class FakeImap {
            async connect() {}
            async list() { return [{ path: 'INBOX.Trash', name: 'Trash', specialUse: '\\Trash' }]; }
            async getMailboxLock() { return { release() {} }; }
            async messageFlagsAdd(range, flags) { actionsLog.push({ op: 'add', range, flags }); }
            async messageFlagsRemove(range, flags) { actionsLog.push({ op: 'remove', range, flags }); }
            async messageMove(range, dest) { actionsLog.push({ op: 'move', range, dest }); }
            async logout() {}
        }

        const lookupOk = async () => [{ address: '93.184.216.34', family: 4 }];
        const cfg = { userId: 7, email: 'u@sipesv.com', password: 'pw', imap_host: 'mail.sipesv.com' };

        const r1 = await bulkUpdateMessages(cfg, 'INBOX', [101, 102, 101], 'mark_read', { ImapFlow: FakeImap, lookup: lookupOk });
        assert.equal(r1.count, 2);
        assert.equal(actionsLog[0].op, 'add');
        assert.equal(actionsLog[0].range, '101,102');

        const r2 = await bulkUpdateMessages(cfg, 'INBOX', [201, 202], 'delete', { ImapFlow: FakeImap, lookup: lookupOk });
        assert.equal(r2.movedToTrash, true);
        assert.equal(actionsLog[1].op, 'move');
        assert.equal(actionsLog[1].dest, 'INBOX.Trash');

        await assert.rejects(
            () => bulkUpdateMessages(cfg, 'INBOX', [1], 'drop_all', { ImapFlow: FakeImap, lookup: lookupOk }),
            /Acción masiva no permitida/i
        );
    });

    it('Bloque 1c: resolveInlineCidImages, uint8ArrayToBase64 y borradores autoguardados por usuario', () => {
        const html = '<p>Logo: <img src="cid:logo-1@sipesv.com"><img src="cid:evil-html"></p>';
        const resolved = resolveInlineCidImages(html, [
            { contentId: '<logo-1@sipesv.com>', contentType: 'image/png', contentBase64: 'iVBORw0KGgo=' },
            { contentId: '<evil-html>', contentType: 'text/html', contentBase64: 'PHNjcmlwdD4=' }
        ]);
        assert.ok(resolved.includes('src="data:image/png;base64,iVBORw0KGgo="'));
        assert.ok(!resolved.includes('data:text/html'));

        const sampleBytes = new Uint8Array([72, 111, 108, 97]);
        assert.equal(uint8ArrayToBase64(sampleBytes), 'SG9sYQ==');

        // Simular localStorage para borradores
        const store = new Map();
        const origLs = globalThis.localStorage;
        globalThis.localStorage = {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: (k) => store.delete(k)
        };
        try {
            saveEmailDraft(42, { to: 'cliente@empresa.com', subject: 'Borrador Cierre', bodyHtml: '<p>Hola</p>' });
            const loaded = loadEmailDraft(42);
            assert.equal(loaded.to, 'cliente@empresa.com');
            assert.equal(loaded.subject, 'Borrador Cierre');
            assert.equal(loadEmailDraft(99), null, 'Los borradores deben estar aislados por usuario');
            clearEmailDraft(42);
            assert.equal(loadEmailDraft(42), null);
        } finally {
            globalThis.localStorage = origLs;
        }
    });

    it('Bloque 2: parseEmailToMovementDraft extrae contenedor, fecha, horario, temperaturas y productos de correo real', () => {
        const catalog = [
            { id: 'prod-1', sku: '303000410', description: 'MEDALLON F 2200 G UNID' },
            { id: 'prod-2', sku: '303000243', description: 'TORTITA F 220 G UNID' },
            { id: 'prod-3', sku: '30300062', description: 'CHICHARRON PRIMI UN' }
        ];

        const htmlEmail = `
          <table>
            <tr>
              <td>6174</td><td>-20</td><td>RT-416</td><td>GUATE</td><td>362507</td>
              <td>COMP DE TRASLADO</td><td>362507</td><td>24/12/2026 06:00</td><td>07:40</td>
              <td>303000410</td><td>MEDALLON F 2200 G UNID</td><td>1/3/2027</td><td>-14</td>
              <td>2300</td><td>9982</td><td>575</td><td>CESTAS</td>
            </tr>
            <tr>
              <td>6174</td><td>-20</td><td>RT-416</td><td>GUATE</td><td>362507</td>
              <td>COMP DE TRASLADO</td><td>362507</td><td>24/12/2026 06:00</td><td>07:40</td>
              <td>303000243</td><td>TORTITA F 220 G UNID</td><td>1/3/2027</td><td>-15.4</td>
              <td>2775</td><td>13320</td><td>925</td><td>CESTAS</td>
            </tr>
            <tr>
              <td>6174</td><td>-20</td><td>RT-416</td><td>GUATE</td><td>362507</td>
              <td>COMP DE TRASLADO</td><td>362507</td><td>24/12/2026 06:00</td><td>07:40</td>
              <td>30300062</td><td>CHICHARRON PRIMI UN</td><td>1/6/2027</td><td>-13.2</td>
              <td>1500</td><td>7500</td><td>300</td><td>CESTAS</td>
            </tr>
          </table>
        `;

        const result = parseEmailToMovementDraft(
            {
                subject: 'INGRESO DE CONTENEDOR N° 6174',
                html: htmlEmail,
                date: '2026-12-24T13:47:00.000Z',
                from: [{ address: 'almacenamiento@sipesv.com' }]
            },
            catalog,
            ['Comprobante de Traslado', 'Factura']
        );

        assert.equal(result.draft.type, 'in');
        assert.equal(result.draft.equipment, '6174');
        assert.equal(result.draft.carrier, 'RT-416');
        assert.equal(result.draft.refNumber, '362507');
        assert.equal(result.draft.refType, 'Comprobante de Traslado');
        assert.equal(result.draft.date, '2026-12-24');
        assert.equal(result.draft.timeStart, '06:00');
        assert.equal(result.draft.timeEnd, '07:40');
        assert.equal(result.stats.matchedItemsCount, 3);
        assert.equal(result.draft.items.length, 3);
        assert.equal(result.draft.items[0].productId, 'prod-1');
        assert.equal(result.draft.items[0].temperature, -14);
        assert.equal(result.draft.items[0].qtyUnits, 2300);
        assert.equal(result.draft.items[0].qtyPounds, 9982);
        assert.equal(result.draft.items[0].qtyBaskets, 575);
        assert.equal(result.draft.items[1].temperature, -15.4);
        assert.equal(result.draft.items[2].temperature, -13.2);

        // Verificar detección de Salida ('out') en correos de RETIRO
        const retiro = parseEmailToMovementDraft(
            { subject: 'RETIRO', text: 'Despacho orden 998811', date: '2026-12-23T15:00:00Z' },
            catalog,
            ['Factura']
        );
        assert.equal(retiro.draft.type, 'out');
    });

    it('Bloque 3: Mi Perfil (/auth/me/password y /auth/me/sessions) valida contraseña actual y bloquea IDOR', async () => {
        const router = express.Router();
        registerAuthAndSecurityRoutes(router, {
            authLimiter: (_req, _res, next) => next(),
            bcrypt: {
                compare: async (plain, hash) => hash === `hash:${plain}`,
                hash: async (plain) => `hash:${plain}`
            }
        });

        const putPassword = findRouteHandler(router, 'put', '/auth/me/password');
        const getSessions = findRouteHandler(router, 'get', '/auth/me/sessions');
        const delOtherSessions = findRouteHandler(router, 'delete', '/auth/me/sessions/others');
        const delOneSession = findRouteHandler(router, 'delete', '/auth/me/sessions/:id');

        const userReq = { id: 5, username: 'operador', role: 'user', sessionId: 'sess-current' };

        pool.query = async (sql, params = []) => {
            if (sql.includes('SELECT id, username, password, isActive FROM users')) {
                return [[{ id: 5, username: 'operador', password: 'hash:OldPassword1', isActive: 1 }]];
            }
            if (sql.includes('DELETE FROM active_sessions WHERE userId = ? AND id != ?')) {
                return [{ affectedRows: 2 }];
            }
            if (sql.includes('SELECT id, userId, username, ip_address')) {
                return [[
                    { id: 'sess-current', userId: 5, username: 'operador', ip_address: '1.1.1.1', user_agent: 'Chrome' },
                    { id: 'sess-mobile', userId: 5, username: 'operador', ip_address: '2.2.2.2', user_agent: 'Android' }
                ]];
            }
            if (sql.includes('DELETE FROM active_sessions WHERE id = ? AND userId = ?')) {
                return [{ affectedRows: params[0] === 'sess-mobile' && params[1] === 5 ? 1 : 0 }];
            }
            return [{ affectedRows: 1 }];
        };

        // Contraseña actual incorrecta -> 400
        const badPass = await invokeRoute(putPassword, {
            user: userReq,
            headers: {},
            body: { currentPassword: 'WrongPassword', newPassword: 'NewPassword123' }
        });
        assert.equal(badPass.statusCode, 400);

        // Cambio válido -> 200 y revoca 2 otras sesiones
        const goodPass = await invokeRoute(putPassword, {
            user: userReq,
            headers: {},
            body: { currentPassword: 'OldPassword1', newPassword: 'NewPassword123', revokeOtherSessions: true }
        });
        assert.equal(goodPass.statusCode, 200);
        assert.equal(goodPass.body.revokedOtherSessions, 2);

        // Listar sesiones propias marca isCurrent correctamente
        const sessList = await invokeRoute(getSessions, { user: userReq, headers: {} });
        assert.equal(sessList.statusCode, 200);
        assert.equal(sessList.body.sessions.find((s) => s.id === 'sess-current').isCurrent, true);
        assert.equal(sessList.body.sessions.find((s) => s.id === 'sess-mobile').isCurrent, false);

        // Bloquea cerrar la sesión actual por :id -> 409
        const selfDel = await invokeRoute(delOneSession, { user: userReq, headers: {}, params: { id: 'sess-current' } });
        assert.equal(selfDel.statusCode, 409);

        // Anti-IDOR: sesión de otro usuario devuelve 404
        const foreignDel = await invokeRoute(delOneSession, { user: userReq, headers: {}, params: { id: 'sess-admin-999' } });
        assert.equal(foreignDel.statusCode, 404);

        // Cerrar sesión remota propia -> 200
        const mobileDel = await invokeRoute(delOneSession, { user: userReq, headers: {}, params: { id: 'sess-mobile' } });
        assert.equal(mobileDel.statusCode, 200);

        // Cerrar todas las demás sesiones -> 200
        const othersDel = await invokeRoute(delOtherSessions, { user: userReq, headers: {} });
        assert.equal(othersDel.statusCode, 200);
        assert.equal(othersDel.body.closedCount, 2);
    });

    it('Bloque 4: Verificación estructural de Alertas Dashboard, Mi Perfil en Sidebar y paginación en ProductList / SystemLog', () => {
        const dashSrc = fs.readFileSync(path.join(ROOT, 'src/components/Dashboard.jsx'), 'utf8');
        const sidebarSrc = fs.readFileSync(path.join(ROOT, 'src/components/Sidebar.jsx'), 'utf8');
        const prodListSrc = fs.readFileSync(path.join(ROOT, 'src/components/Products/ProductList.jsx'), 'utf8');
        const logSrc = fs.readFileSync(path.join(ROOT, 'src/components/Security/Audit/SystemLog.jsx'), 'utf8');

        assert.match(dashSrc, /Centro de Alertas Operativas/);
        assert.match(dashSrc, /operationalAlerts/);
        assert.match(sidebarSrc, /onOpenProfile/);
        assert.match(sidebarSrc, /Mi Perfil/);
        assert.match(prodListSrc, /paginatedProducts/);
        assert.match(prodListSrc, /products-page-size/);
        assert.match(logSrc, /paginatedLogs/);
        assert.match(logSrc, /logs-page-size/);
    });
});
