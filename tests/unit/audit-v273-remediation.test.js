import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../../server/db.js';
import app from '../../api/index.js';
import { emitCutToSipe } from '../../server/services/sipeBillingService.js';
import { ensureCascadingIntegrity } from '../../src/utils/summary2Engine.js';
import {
    getMovementStockFactor,
    saveLocalSnapshot,
    loadLocalSnapshot,
    enqueueOfflineOperation,
    getOfflineQueue,
    setActiveOfflineUser,
    clearSensitiveOfflineSnapshots
} from '../../src/utils/onDemandOffline.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const getRouteLayer = (routePath, method) => {
    const routerStack = app._router.stack
        .find(layer => layer.route?.path === '/api' || layer.name === 'router')
        ?.handle?.stack || [];
    const layer = routerStack.find(l => l.route?.path === routePath && l.route?.methods?.[method]);
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${routePath} debe existir`);
    return layer;
};

const createMockRes = () => {
    const state = { status: 200, body: null };
    return {
        state,
        status(code) { state.status = code; return this; },
        json(data) { state.body = data; return this; }
    };
};

describe('Suite Integral de Regresión — Remediación Auditoría v2.7.173', () => {
    beforeEach(() => {
        if (typeof globalThis.localStorage === 'undefined') {
            const store = new Map();
            globalThis.localStorage = {
                getItem: (k) => (store.has(k) ? store.get(k) : null),
                setItem: (k, v) => { store.set(k, String(v)); },
                removeItem: (k) => { store.delete(k); },
                clear: () => { store.clear(); }
            };
        } else {
            globalThis.localStorage.clear();
        }
        setActiveOfflineUser(null, { reset: true });
    });

    it('P0-1: POST /billing/emit bloquea SSRF (sipeApiUrl), cross-module RBAC y cortes inexistentes (no confía en cutData)', async () => {
        const emitLayer = getRouteLayer('/billing/emit', 'post');
        const rbacMiddleware = emitLayer.route.stack[1];
        const handler = emitLayer.route.stack[emitLayer.route.stack.length - 1].handle;

        // 1. Usuario con permiso edit solo en insurance NO puede emitir corte daily
        const resCross = createMockRes();
        let nextCalled = false;
        await rbacMiddleware.handle(
            {
                body: { cutId: 'dc-1', cutType: 'daily' },
                user: { id: 9, username: 'seguros_op', role: 'user', permissions: { insurance: { view: true, edit: true } } }
            },
            resCross,
            () => { nextCalled = true; }
        );
        assert.equal(nextCalled, false);
        assert.equal(resCross.state.status, 403);

        // 2. emitCutToSipe ignora req.body.cutData si el cutId no existe en BD (404)
        const originalQuery = pool.query;
        try {
            pool.query = async (sql) => {
                if (sql.includes('SHOW COLUMNS')) return [[{ Field: 'dte_status' }]];
                if (sql.includes('FROM daily_cuts WHERE id = ?')) return [[]];
                return [[]];
            };

            await assert.rejects(
                () => emitCutToSipe({
                    cutId: 'fake-cut-id',
                    cutType: 'daily',
                    cutData: { id: 'fake-cut-id', totalsData: { subtotal: 9999 } },
                    options: { sipeApiUrl: 'https://evil.attacker.invalid', forceReemit: true },
                    user: { id: 1, username: 'admin', role: 'admin' }
                }),
                (err) => err.statusCode === 404 || /no encontrado/i.test(err.message)
            );
        } finally {
            pool.query = originalQuery;
        }

        // 3. Handler de /billing/emit no propaga opciones peligrosas en sipeBillingService
        const billingSrc = fs.readFileSync(path.join(ROOT, 'server/routes/billing.js'), 'utf8');
        const sipeSrc = fs.readFileSync(path.join(ROOT, 'server/services/sipeBillingService.js'), 'utf8');
        const sipeCodeNoComments = sipeSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
        assert.ok(!sipeCodeNoComments.includes('options.sipeApiUrl'), 'sipeBillingService no debe leer options.sipeApiUrl del cliente');
        assert.ok(!sipeCodeNoComments.includes('process.env.JWT_SECRET'), 'sipeBillingService no debe firmar tokens SIPE con JWT_SECRET de la app');
        assert.match(sipeSrc, /FOR UPDATE/);
        assert.match(sipeSrc, /SET current_number = current_number \+ 1/);
        assert.ok(billingSrc.includes('sanitizeBillingOptions') || billingSrc.includes('condicionOperacion'));
        assert.ok(handler);
    });

    it('P0-2: Previene escalamiento case-insensitive ("ADMIN"), role_id Administrador, permisos custom por no-admins y borrado de permissions al editar', async () => {
        const postUser = getRouteLayer('/users', 'post').route.stack.at(-1).handle;
        const putUser = getRouteLayer('/users/:id', 'put').route.stack.at(-1).handle;
        const deleteRole = getRouteLayer('/roles/:id', 'delete').route.stack.at(-1).handle;
        const originalQuery = pool.query;

        try {
            // 1. No-admin enviando role: "ADMIN" (bypass case-insensitive ENUM)
            const resAdminCase = createMockRes();
            await postUser(
                {
                    body: { username: 'escalator', password: 'Password123!', role: 'ADMIN' },
                    user: { id: 5, username: 'sup', role: 'user' }
                },
                resAdminCase
            );
            assert.equal(resAdminCase.state.status, 403);

            // 2. No-admin enviando permissions personalizados en POST /users
            const resPerms = createMockRes();
            await postUser(
                {
                    body: { username: 'op2', password: 'Password123!', role: 'user', permissions: { settings: { all: true } } },
                    user: { id: 5, username: 'sup', role: 'user' }
                },
                resPerms
            );
            assert.equal(resPerms.state.status, 403);

            // 3. PUT /users/:id sin enviar `permissions` NO debe sobrescribir users.permissions con NULL
            let updateSql = '';
            pool.query = async (sql) => {
                if (sql.includes('SELECT id, username, role, isActive')) {
                    return [[{ id: 10, username: 'oper1', role: 'user', isActive: 1 }]];
                }
                if (sql.includes('UPDATE users SET')) {
                    updateSql = sql;
                    return [{ affectedRows: 1 }];
                }
                if (sql.includes('FROM roles WHERE id = ?')) {
                    return [[{ id: 2, name: 'Almacenista' }]];
                }
                return [[]];
            };

            const resPutPreserve = createMockRes();
            await putUser(
                {
                    params: { id: '10' },
                    body: { username: 'oper1', role: 'user', role_id: 2, isActive: 1 },
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                resPutPreserve
            );
            assert.equal(resPutPreserve.state.status, 200);
            assert.ok(!updateSql.includes('permissions=?'), 'PUT /users/:id sin permissions no debe pisar la columna permissions');

            // 4. DELETE /roles/:id rechaza con 409 cuando hay usuarios asignados al rol
            pool.query = async (sql) => {
                if (sql.includes('FROM roles WHERE id = ?')) return [[{ id: 3, name: 'Supervisor' }]];
                if (sql.includes('COUNT(*)') && sql.includes('FROM users WHERE role_id')) return [[{ cnt: 2, count: 2 }]];
                return [[]];
            };

            const resDelRole = createMockRes();
            await deleteRole(
                { params: { id: '3' }, user: { id: 1, username: 'admin', role: 'admin' } },
                resDelRole
            );
            assert.equal(resDelRole.state.status, 409);
        } finally {
            pool.query = originalQuery;
        }
    });

    it('P1-5: POST /auth/logout cierra IDOR (usa solo req.user.sessionId + userId) y PUT /notifications/:id/read aísla globales', async () => {
        const logoutHandler = getRouteLayer('/auth/logout', 'post').route.stack.at(-1).handle;
        const readNotifHandler = getRouteLayer('/notifications/:id/read', 'put').route.stack.at(-1).handle;
        const originalQuery = pool.query;

        try {
            let capturedLogoutSql = '';
            let capturedLogoutParams = [];
            pool.query = async (sql, params) => {
                if (sql.includes('DELETE FROM active_sessions')) {
                    capturedLogoutSql = sql;
                    capturedLogoutParams = params;
                }
                return [{ affectedRows: 1 }];
            };

            const resLogout = createMockRes();
            await logoutHandler(
                {
                    body: { sessionId: 'victim-admin-session-999' },
                    user: { id: 7, username: 'auditor', role: 'user', sessionId: 'own-session-7' }
                },
                resLogout
            );
            assert.equal(resLogout.state.status, 200);
            assert.match(capturedLogoutSql, /userId\s*=\s*\?/);
            assert.deepEqual(capturedLogoutParams, ['own-session-7', 7]);

            let capturedNotifSql = '';
            pool.query = async (sql) => {
                if (sql.includes('UPDATE notifications')) capturedNotifSql = sql;
                return [{ affectedRows: 1 }];
            };
            const resNotif = createMockRes();
            await readNotifHandler(
                { params: { id: '55' }, user: { id: 7, username: 'auditor', role: 'user' } },
                resNotif
            );
            assert.equal(resNotif.state.status, 200);
            assert.ok(!capturedNotifSql.includes('userId IS NULL'), 'No-admin no debe marcar notificaciones globales');
        } finally {
            pool.query = originalQuery;
        }
    });

    it('P0-6 & P0-8: getMovementStockFactor y clearSensitiveOfflineSnapshots corrigen signo offline y aíslan cuentas', async () => {
        assert.equal(getMovementStockFactor('in'), 1);
        assert.equal(getMovementStockFactor('IN'), 1);
        assert.equal(getMovementStockFactor('entrada'), 1);
        assert.equal(getMovementStockFactor('out'), -1);
        assert.equal(getMovementStockFactor('salida'), -1);

        setActiveOfflineUser({ id: 42, username: 'oper42' });
        saveLocalSnapshot('users', [{ id: 1, username: 'admin' }]);
        saveLocalSnapshot('dailyCuts', [{ id: 'dc-1' }]);
        saveLocalSnapshot('products', [{ id: 'p-1', sku: '33003871' }]);
        enqueueOfflineOperation({
            type: 'CREATE_MOVEMENT',
            module: 'movements',
            label: 'Ingreso offline',
            method: 'POST',
            endpoint: '/api/movements',
            body: { id: 'm-42', type: 'in' },
            entityId: 'm-42'
        });

        setActiveOfflineUser(null, { loggedOut: true });
        await clearSensitiveOfflineSnapshots();

        assert.equal(globalThis.localStorage.getItem('inv_ondemand_queue_v1'), null);
        assert.deepEqual(loadLocalSnapshot('users', []), []);
        assert.deepEqual(loadLocalSnapshot('dailyCuts', []), []);

        setActiveOfflineUser({ id: 42, username: 'oper42' });
        assert.equal(getOfflineQueue().length, 1);
        assert.equal(getOfflineQueue()[0].entityId, 'm-42');
    });

    it('P0-7: POST /inventory-adjustments valida checkLockedCuts y 409 VERSION_CONFLICT', async () => {
        const adjHandler = getRouteLayer('/inventory-adjustments', 'post').route.stack.at(-1).handle;
        const originalGetConnection = pool.getConnection;

        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('FROM daily_cuts') || sql.includes('FROM insurance_cuts')) return [[]];
                    if (sql.includes('FROM products WHERE id = ?')) {
                        return [[{
                            id: 'p-1',
                            sku: '33003871',
                            stockUnits: 100,
                            stockPounds: 50,
                            stockBaskets: 5,
                            updated_at: '2026-12-09T18:00:00.000Z'
                        }]];
                    }
                    return [[]];
                },
                rollback: async () => {},
                commit: async () => {},
                release: () => {}
            });

            const resConflict = createMockRes();
            await adjHandler(
                {
                    body: {
                        productId: 'p-1',
                        stockUnits: 90,
                        stockPounds: 45,
                        stockBaskets: 4,
                        reason: 'Conteo físico',
                        baseVersion: { updatedAt: '2026-12-09T12:00:00.000Z' }
                    },
                    headers: {},
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                resConflict
            );
            assert.equal(resConflict.state.status, 409);
            assert.equal(resConflict.state.body.code, 'VERSION_CONFLICT');
        } finally {
            pool.getConnection = originalGetConnection;
        }
    });

    it('P1-4: ensureCascadingIntegrity respeta precio = 0 y preserveStockFinalAtIndex', () => {
        const rows = [
            { fecha: '2026-12-01', stockInicial: 100, entradas: 20, salidas: 10, stockFinal: 150, precio: 0 },
            { fecha: '2026-12-02', stockInicial: 0, entradas: 5, salidas: 15, stockFinal: 0, precio: 0.038 }
        ];
        const res = ensureCascadingIntegrity(rows, 0.038, 0, { preserveStockFinalAtIndex: true });
        assert.equal(res[0].stockFinal, 150, 'Debe preservar stockFinal editado manualmente en el índice inicial');
        assert.equal(res[0].totalMonto, 0, 'Debe respetar precio = 0 sin revertir a defaultRate');
        assert.equal(res[1].stockInicial, 150, 'Debe encadenar el stockFinal editado hacia el día siguiente');
        assert.equal(res[1].stockFinal, 140);
    });

    it('P1-10: POST /system-logs rechaza acciones privilegiadas falsificadas y PUT /contract-rates rechaza valores no finitos/negativos', async () => {
        const postLog = getRouteLayer('/system-logs', 'post').route.stack.at(-1).handle;
        const putRates = getRouteLayer('/contract-rates', 'put').route.stack.at(-1).handle;
        const originalQuery = pool.query;

        try {
            pool.query = async (sql) => {
                if (sql.includes('FROM system_config')) return [[]];
                return [{ affectedRows: 1 }];
            };

            const resLog = createMockRes();
            await postLog(
                {
                    body: { action: 'RESTORE_BACKUP', module: 'system', details: 'Fake log' },
                    user: { id: 5, username: 'op', role: 'user' },
                    headers: {}
                },
                resLog
            );
            assert.equal(resLog.state.status, 400);

            const resRates = createMockRes();
            await putRates(
                {
                    body: { defaultStorageRatePounds: 'not-a-number', ivaRate: -0.5 },
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                resRates
            );
            assert.equal(resRates.state.status, 400);
        } finally {
            pool.query = originalQuery;
        }
    });

    it('P0-5 & P1-3 & P2-5: Verificación estructural de ConfirmDialog Portal móvil, sw.js v5, vercel.json y package.json', () => {
        const confirmSrc = fs.readFileSync(path.join(ROOT, 'src/components/Common/ConfirmDialog.jsx'), 'utf8');
        const cssSrc = fs.readFileSync(path.join(ROOT, 'src/index.css'), 'utf8');
        const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));

        assert.match(confirmSrc, /createPortal/);
        assert.match(confirmSrc, /confirm-dialog-overlay/);
        assert.match(confirmSrc, /stopImmediatePropagation/);
        assert.match(cssSrc, /\.confirm-dialog-overlay[\s\S]*z-index:\s*1500\s*!important/);
        assert.ok(!cssSrc.startsWith('@import url('), 'No debe tener @import duplicado de Google Fonts en src/index.css');
        assert.match(swSrc, /inventario-shell-v5-ondemand/);
        assert.match(swSrc, /version\.json/);
        assert.match(swSrc, /changelog\.json/);
        assert.equal(pkg.scripts.test, 'node --test tests/*.test.js tests/unit/*.test.js');
        assert.ok(vercel.functions?.['api/index.js']?.maxDuration >= 30);
        assert.ok(fs.existsSync(path.join(ROOT, 'tmp/db_output.txt')) === false, 'tmp/db_output.txt no debe existir en el repo');

        // Regresión Vercel Hobby: api/ debe mantenerse <= 12 funciones Serverless (idealmente 1: api/index.js)
        const countApiJsFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((acc, entry) => {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) return acc + countApiJsFiles(full);
            return acc + (/\.(js|mjs|cjs|ts)$/i.test(entry.name) ? 1 : 0);
        }, 0);
        const apiFnCount = countApiJsFiles(path.join(ROOT, 'api'));
        assert.ok(apiFnCount <= 2, `api/ debe contener como máximo 2 archivos (actual: ${apiFnCount}) para respetar el límite de 12 funciones en Vercel Hobby`);
    });
});
