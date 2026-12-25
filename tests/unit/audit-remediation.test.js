import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../../server/db.js';
import app from '../../api/index.js';
import { hasModulePermission } from '../../server/middleware/auth.js';
import { formatSqlDateOnly, formatDailyCutRow } from '../../server/utils/helpers.js';
import {
    validateMailHost,
    resolveAndAssertSafeMailHost,
    sanitizeOutgoingEmailHtml,
    encryptPassword
} from '../../server/services/emailService.js';
import {
    shouldReuseMainPool,
    buildCutDtePayload
} from '../../server/services/sipeBillingService.js';
import { buildDailyCutEmailTables } from '../../src/utils/emailSystemDataBuilders.js';
import { validateClientFile } from '../../src/utils/emailHtmlUtils.js';
import { parseEmailToMovementDraft } from '../../src/utils/emailToMovementParser.js';
import {
    setActiveOfflineUser,
    enqueueOfflineOperation,
    saveOfflineQueue,
    syncOfflineQueueWithServer
} from '../../src/utils/onDemandOffline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const getRouteLayer = (routePath, method) => {
    const routerStack = app._router.stack
        .find((layer) => layer.route?.path === '/api' || layer.name === 'router')
        ?.handle?.stack || [];
    const layer = routerStack.find((l) => l.route?.path === routePath && l.route?.methods?.[method]);
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${routePath} debe existir`);
    return layer;
};

const createMockRes = () => {
    const state = { status: 200, body: null, headers: {} };
    return {
        state,
        setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
        getHeader(k) { return state.headers[k.toLowerCase()]; },
        status(code) { state.status = code; return this; },
        json(data) { state.body = data; return this; }
    };
};

describe('Auditoría Integral — Pruebas de Regresión (Bloques 1 a 4)', () => {
    it('Bloque 1a: SSRF bloquea IPv6 IPv4-mapped en hex, NAT64 y 6to4; XSS limpia eventos con barra, entidades HTML y etiquetas anidadas', async () => {
        for (const badIpv6 of ['::ffff:7f00:1', '0:0:0:0:0:ffff:a9fe:a9fe', '64:ff9b::127.0.0.1', '2002:7f00:0001::1']) {
            assert.equal(validateMailHost(badIpv6).valid, false, `Debió bloquear IPv6 interno: ${badIpv6}`);
        }

        await assert.rejects(
            () => resolveAndAssertSafeMailHost('rebind-v6.example.com', {
                lookup: async () => [{ address: '::ffff:7f00:1', family: 6 }]
            }),
            (err) => err.statusCode === 400
        );

        const dirtyHtml = [
            '<img/onerror=alert(1) src=x>',
            '<scr<script></script>ipt>alert(2)</script>',
            '<a href="&#106;avascript:alert(3)">click</a>',
            '<img src="data:image/svg+xml;base64,PHN2Zz4=">',
            '<div style=expression(alert(4))>ok</div>'
        ].join('');
        const clean = sanitizeOutgoingEmailHtml(dirtyHtml);
        assert.doesNotMatch(clean, /onerror/i);
        assert.doesNotMatch(clean, /<script/i);
        assert.doesNotMatch(clean, /javascript:/i);
        assert.doesNotMatch(clean, /data:image\/svg/i);
        assert.doesNotMatch(clean, /expression\s*\(/i);
    });

    it('Bloque 1b: Bloquea reutilización de contraseña guardada al cambiar host SMTP/IMAP y restringe /email/config a permisos de correo', async () => {
        const postCfgLayer = getRouteLayer('/email/config', 'post');
        const cfgMw = postCfgLayer.route.stack[postCfgLayer.route.stack.length - 2].handle;
        const cfgHandler = postCfgLayer.route.stack[postCfgLayer.route.stack.length - 1].handle;

        // Auditor solo lectura (export en summary2, sin permisos email) debe recibir 403
        const resAuditor = createMockRes();
        let passed = false;
        cfgMw(
            { user: { id: 9, role: 'user', permissions: { summary2: { view: true, export: true } } }, body: {} },
            resAuditor,
            () => { passed = true; }
        );
        assert.equal(passed, false);
        assert.equal(resAuditor.state.status, 403);

        // Cambio de smtp_host sin reingresar contraseña debe retornar 400
        const originalQuery = pool.query;
        const storedEncrypted = encryptPassword('SecretCorpMail!26');
        try {
            pool.query = async (sql) => {
                if (sql.includes('FROM user_email_accounts')) {
                    return [[{
                        id: 'acc-1',
                        userId: 7,
                        email: 'user7@empresa.com',
                        password: storedEncrypted,
                        imap_host: 'imap.empresa.com',
                        smtp_host: 'smtp.empresa.com'
                    }]];
                }
                return [[]];
            };
            const resHostSwap = createMockRes();
            await cfgHandler(
                {
                    user: { id: 7, username: 'u7', role: 'admin' },
                    body: {
                        email: 'user7@empresa.com',
                        password: '',
                        imap_host: 'imap.empresa.com',
                        smtp_host: 'evil.attacker.example'
                    }
                },
                resHostSwap
            );
            assert.equal(resHostSwap.state.status, 400);
            assert.match(resHostSwap.state.body.error, /contraseña/i);
        } finally {
            pool.query = originalQuery;
        }

        // Equivalencia inventory-count create/edit funciona incluso con create: false explícito
        assert.equal(
            hasModulePermission({ 'inventory-count': { view: true, create: false, edit: true } }, 'inventory-count', 'create'),
            true
        );
    });

    it('Bloque 2: SIPE respeta diasCredito=0, valida SIPE_DB_PASS y devuelve 400 en cortes vacíos; ajustes físicos bloquean fecha real de hoy', async () => {
        assert.equal(
            shouldReuseMainPool({
                DB_HOST: 'db.local',
                DB_USER: 'root',
                DB_NAME: 'inv',
                DB_PASS: 'passA',
                SIPE_DB_PASS: 'passB'
            }),
            false
        );

        const payload = buildCutDtePayload({
            cutType: 'daily_cut',
            cutData: {
                id: 'cut-1',
                startDate: '2026-12-01',
                endDate: '2026-12-05',
                congeladosData: [{ fecha: '2026-12-01', stockFinal: 1000, precio: 0.001, totalMonto: 1.00 }],
                preparadosData: [],
                servicesData: []
            },
            options: { condicionOperacion: 2, diasCredito: 0 }
        });
        assert.equal(payload.diasCredito, 0);

        assert.throws(
            () => buildCutDtePayload({
                cutType: 'daily_cut',
                cutData: { id: 'cut-empty', startDate: '2026-12-01', endDate: '2026-12-05', congeladosData: [], preparadosData: [], servicesData: [] }
            }),
            (err) => err.statusCode === 400
        );

        assert.equal(formatSqlDateOnly('not-a-date'), null);
        const strippedSummary = formatDailyCutRow({
            id: 'c-sum',
            startDate: '2026-12-01',
            endDate: '2026-12-05',
            isLocked: 1,
            congeladosData: '[]',
            preparadosData: '[]',
            servicesData: '[]',
            totalsData: '{"totalGeneral": 120}',
            dte_payload: '{"huge":true}'
        }, 4, true);
        assert.equal('dte_payload' in strippedSummary, false);

        // POST /inventory-adjustments no permite bypass con date futura si hoy está en corte cerrado
        const adjHandler = getRouteLayer('/inventory-adjustments', 'post').route.stack.at(-1).handle;
        const originalGetConn = pool.getConnection;
        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('FROM daily_cuts')) {
                        return [[{ id: 'c-lock', title: 'Corte Vigente', startDate: '2026-01-01', endDate: '2026-12-31' }]];
                    }
                    return [[]];
                },
                rollback: async () => {},
                release: () => {}
            });
            const resBypass = createMockRes();
            await adjHandler(
                {
                    user: { id: 1, username: 'admin', role: 'admin' },
                    body: {
                        productId: 'p1',
                        stockUnits: 10,
                        stockPounds: 5,
                        stockBaskets: 1,
                        reason: 'Intento bypass',
                        date: '2099-01-01'
                    }
                },
                resBypass
            );
            assert.equal(resBypass.state.status, 409);
        } finally {
            pool.getConnection = originalGetConn;
        }

        // POST /movements rechaza temperatura fuera de rango con 400
        const postMovHandler = getRouteLayer('/movements', 'post').route.stack.at(-1).handle;
        const resBadTemp = createMockRes();
        await postMovHandler(
            {
                user: { id: 1, username: 'admin', role: 'admin' },
                body: {
                    id: 'm-temp-bad',
                    type: 'in',
                    date: '2026-12-20',
                    items: [{ productId: 'p1', qtyUnits: 1, qtyPounds: 2, qtyBaskets: 0, temperature: 9999 }]
                }
            },
            resBadTemp
        );
        assert.equal(resBadTemp.state.status, 400);
        assert.match(resBadTemp.state.body.error, /temperatura/i);

        // GET /movements?envelope=true sin limit calcula total y totalPages reales
        const getMovHandler = getRouteLayer('/movements', 'get').route.stack.at(-1).handle;
        const origQ = pool.query;
        try {
            pool.query = async (sql) => {
                if (sql.includes('FROM movements')) return [[{ id: 'm1', type: 'in', date: '2026-12-20' }]];
                return [[]];
            };
            const resEnv = createMockRes();
            await getMovHandler({ query: { envelope: 'true' }, user: { id: 1, role: 'admin' } }, resEnv);
            assert.equal(resEnv.state.body.total, 1);
            assert.equal(resEnv.state.body.totalPages, 1);
        } finally {
            pool.query = origQ;
        }
    });

    it('Bloque 3 y 4: Offline sin fuga post-401 ni tormenta 5xx, totales resumen en cortes, límites de adjuntos y guardias frontend/SW', async () => {
        // Mock mínimo de localStorage y window.fetch para probar aislamiento tras logout y backoff 5xx
        const memStore = new Map();
        const prevLS = globalThis.localStorage;
        const prevWin = globalThis.window;
        globalThis.localStorage = {
            getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
            setItem: (k, v) => { memStore.set(k, String(v)); },
            removeItem: (k) => { memStore.delete(k); },
            clear: () => { memStore.clear(); }
        };
        globalThis.window = {
            fetch: async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', db: 'connected' }) }),
            dispatchEvent: () => {}
        };

        try {
            setActiveOfflineUser({ id: 42, username: 'oper42' });
            enqueueOfflineOperation({
                type: 'CREATE_PRODUCT',
                module: 'products',
                label: 'Prod Offline',
                method: 'POST',
                endpoint: '/api/products',
                body: { sku: 'OFF-1' },
                userId: 42
            });
            setActiveOfflineUser(null, { loggedOut: true, sessionExpired: true });
            saveOfflineQueue([{ id: 'op-42', status: 'waiting_auth', userId: '42' }], '42');
            assert.equal(memStore.get('inv_ondemand_queue_v1'), undefined, 'No debe volver a escribir en clave legacy tras logout/401');

            // Backoff exponencial ante HTTP 500
            setActiveOfflineUser({ id: 43, username: 'oper43' });
            enqueueOfflineOperation({
                type: 'CREATE_PRODUCT',
                module: 'products',
                label: 'Prod 500',
                method: 'POST',
                endpoint: '/api/products',
                body: { sku: 'ERR-500' },
                userId: 43
            });
            const syncRes = await syncOfflineQueueWithServer({
                apiFetch: async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }),
                apiBaseUrl: '',
                currentUser: { id: 43, username: 'oper43' }
            });
            assert.equal(syncRes.remaining, 1);
            const saved43 = JSON.parse(memStore.get('inv_ondemand_queue_u_43'));
            assert.equal(saved43[0].attempts, 1);
            assert.ok(saved43[0].nextRetryAt > Date.now(), 'Debe programar nextRetryAt con backoff');
        } finally {
            setActiveOfflineUser(null, { loggedOut: true });
            if (prevLS === undefined) delete globalThis.localStorage;
            else globalThis.localStorage = prevLS;
            if (prevWin === undefined) delete globalThis.window;
            else globalThis.window = prevWin;
        }

        // buildDailyCutEmailTables lee totalGeneral y serviciosMonto en cortes resumen
        const summaryCut = buildDailyCutEmailTables({
            title: 'Corte Resumen',
            startDate: '2026-12-01',
            endDate: '2026-12-05',
            congeladosData: [],
            preparadosData: [],
            servicesData: [],
            totals: { almacenajeMonto: 100, serviciosMonto: 50, subtotal: 150, iva: 19.5, totalGeneral: 169.5 }
        }, { includeDetail: false });
        assert.match(summaryCut.html, /169\.50/);
        assert.match(summaryCut.html, /50\.00/);

        // validateClientFile respeta límites configurados por admin
        const customLimitRes = validateClientFile(
            { name: 'doc.pdf', size: 3 * 1024 * 1024 },
            [],
            { maxFiles: 2, maxTotalBytes: 2 * 1024 * 1024 }
        );
        assert.equal(customLimitRes.valid, false);
        assert.match(customLimitRes.error, /2 MB/);

        // parseEmailToMovementDraft usa fecha local (no UTC rollover)
        const lateLocal = new Date(2026, 11, 24, 22, 30, 0);
        const parsedDraft = parseEmailToMovementDraft({
            subject: 'Ingreso sin fecha explicita',
            text: 'Contenedor 7777',
            date: lateLocal.toISOString()
        });
        assert.equal(parsedDraft.draft.date, '2026-12-24');

        // Guardias estructurales en Frontend y Service Worker
        const emailClientSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/EmailClient.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const summary2Src = fs.readFileSync(path.join(ROOT, 'src/components/Summary/Summary2.jsx'), 'utf8');
        const insuranceSrc = fs.readFileSync(path.join(ROOT, 'src/components/Insurance/InsuranceReport.jsx'), 'utf8');
        const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');

        assert.match(emailClientSrc, /loadMessagesRef/);
        assert.match(sendDocSrc, /wasOpenRef/);
        assert.match(summary2Src, /String\(prev\.id\)\s*===\s*String\(targetCut\.id\)/);
        assert.match(insuranceSrc, /String\(prev\.id\)\s*===\s*String\(currentCut\.id\)/);
        assert.match(swSrc, /inventario-shell-v5-ondemand/);
        assert.match(swSrc, /\.then\(\(\)\s*=>\s*self\.clients\.claim\(\)\)/);
    });
});
