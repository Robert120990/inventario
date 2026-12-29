import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool, { MIGRATIONS } from '../../server/db.js';
import app, { idempotencyMiddleware } from '../../api/index.js';
import {
    acquireTransaction,
    checkEntityVersionConflict,
    extractClientIp,
    formatSqlDateOnly,
    isAllowedCorsOrigin
} from '../../server/utils/helpers.js';
import { formatSqlDateTime } from '../../server/routes/system.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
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
        statusCode: 200,
        setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
        getHeader(k) { return state.headers[k.toLowerCase()]; },
        status(code) { state.status = code; this.statusCode = code; return this; },
        json(data) { state.body = data; return this; }
    };
};

describe('Enterprise Backend Hardening — Core, DB, Security & Sync', () => {
    const origQuery = pool.query;
    const origGetConnection = pool.getConnection;

    afterEach(() => {
        pool.query = origQuery;
        pool.getConnection = origGetConnection;
    });

    it('1. Idempotency: reloj atómico MySQL (DATE_SUB NOW), request_hash 409 mismatch y persistAndRespond seguro', async () => {
        const executedSqls = [];
        let staleRowExists = true;
        let staleDeleteAffected = 1;

        // 1a. Reclamación atómica de lock pendiente obsoleto usando reloj MySQL (affectedRows === 1 -> reintenta INSERT)
        pool.query = async (sql, params) => {
            executedSqls.push({ sql, params });
            if (sql.startsWith('INSERT INTO idempotency_keys')) {
                if (staleRowExists) {
                    const dup = new Error('Duplicate entry');
                    dup.code = 'ER_DUP_ENTRY';
                    dup.errno = 1062;
                    throw dup;
                }
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('SELECT user_id, method, endpoint, status_code')) {
                return [[{
                    user_id: 10,
                    method: 'POST',
                    endpoint: '/api/movements',
                    status_code: 0,
                    response_body: null,
                    request_hash: null,
                    created_at: new Date().toISOString()
                }]];
            }
            if (sql.includes('DELETE FROM idempotency_keys') && sql.includes('DATE_SUB(NOW(), INTERVAL 2 MINUTE)')) {
                if (staleDeleteAffected === 1) staleRowExists = false;
                return [{ affectedRows: staleDeleteAffected }];
            }
            return [{ affectedRows: 1 }];
        };

        let nextCalled = false;
        const res1 = createMockRes();
        await idempotencyMiddleware(
            {
                method: 'POST',
                originalUrl: '/api/movements',
                headers: { 'x-idempotency-key': 'k-stale-1' },
                body: { id: 'm1', qty: 5 },
                user: { id: 10, username: 'op10' }
            },
            res1,
            () => { nextCalled = true; }
        );
        assert.equal(nextCalled, true, 'Debe reclamar la llave obsoleta solo cuando DELETE MySQL afecta 1 fila');
        assert.ok(
            executedSqls.some((q) => q.sql.includes('DATE_SUB(NOW(), INTERVAL 2 MINUTE)')),
            'Debe usar reloj del servidor MySQL DATE_SUB(NOW(), INTERVAL 2 MINUTE)'
        );

        // Si DELETE MySQL afecta 0 filas (aún vigente), debe retornar 409 IDEMPOTENCY_IN_PROGRESS
        staleRowExists = true;
        staleDeleteAffected = 0;
        let nextCalledInProgress = false;
        const resInProgress = createMockRes();
        await idempotencyMiddleware(
            {
                method: 'POST',
                originalUrl: '/api/movements',
                headers: { 'x-idempotency-key': 'k-active-1' },
                body: { id: 'm1', qty: 5 },
                user: { id: 10, username: 'op10' }
            },
            resInProgress,
            () => { nextCalledInProgress = true; }
        );
        assert.equal(nextCalledInProgress, false);
        assert.equal(resInProgress.state.status, 409);
        assert.equal(resInProgress.state.body.code, 'IDEMPOTENCY_IN_PROGRESS');

        // 1b. Misma clave con payload diferente -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
        const stored = new Map();
        pool.query = async (sql, params) => {
            if (sql.startsWith('INSERT INTO idempotency_keys') && !sql.includes('ON DUPLICATE KEY')) {
                if (stored.has(params[0])) {
                    const dup = new Error('Duplicate');
                    dup.code = 'ER_DUP_ENTRY';
                    throw dup;
                }
                stored.set(params[0], {
                    user_id: params[1],
                    method: params[2],
                    endpoint: params[3],
                    status_code: 0,
                    response_body: null,
                    request_hash: params[4]
                });
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('ON DUPLICATE KEY UPDATE')) {
                stored.set(params[0], {
                    user_id: params[1],
                    method: params[2],
                    endpoint: params[3],
                    status_code: params[4],
                    response_body: params[5],
                    request_hash: params[6]
                });
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('SELECT user_id, method, endpoint')) {
                const row = stored.get(params[0]);
                return [row ? [row] : []];
            }
            return [{ affectedRows: 1 }];
        };

        const resFirst = createMockRes();
        await idempotencyMiddleware(
            {
                method: 'POST',
                originalUrl: '/api/products',
                headers: { 'x-idempotency-key': 'k-hash-1' },
                body: { sku: 'SKU-A', price: 10 },
                user: { id: 10 }
            },
            resFirst,
            async () => { await resFirst.status(200).json({ success: true, id: 'p-1' }); }
        );
        assert.equal(resFirst.state.status, 200);

        const resMismatch = createMockRes();
        let mismatchNext = false;
        await idempotencyMiddleware(
            {
                method: 'POST',
                originalUrl: '/api/products',
                headers: { 'x-idempotency-key': 'k-hash-1' },
                body: { sku: 'SKU-A', price: 999 },
                user: { id: 10 }
            },
            resMismatch,
            () => { mismatchNext = true; }
        );
        assert.equal(mismatchNext, false);
        assert.equal(resMismatch.state.status, 409);
        assert.equal(resMismatch.state.body.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');

        // 1c. persistAndRespond atrapa excepciones de origJson sin unhandled rejection
        const throwingRes = {
            statusCode: 200,
            status(c) { this.statusCode = c; return this; },
            json() { throw new Error('ERR_HTTP_HEADERS_SENT'); }
        };
        await idempotencyMiddleware(
            {
                method: 'POST',
                originalUrl: '/api/products',
                headers: { 'x-idempotency-key': 'k-safe-json' },
                body: { sku: 'SKU-SAFE' },
                user: { id: 10 }
            },
            throwingRes,
            async () => {
                await assert.doesNotReject(() => throwingRes.json({ success: true }));
            }
        );
    });

    it('2. CORS, pool leak en acquireTransaction, extractClientIp, formatSqlDateOnly, checkEntityVersionConflict y api/ estructura', async () => {
        // 2a. CORS rechaza comodín '*' con credentials y rechaza inventario-preview-* en producción/Vercel/ALLOWED_ORIGINS
        assert.equal(isAllowedCorsOrigin('https://evil.example', '*', 'production'), false);
        assert.equal(isAllowedCorsOrigin('https://evil.example', '*, https://app.lil.com.sv', 'production'), false);
        assert.equal(isAllowedCorsOrigin('https://app.lil.com.sv', '*, https://app.lil.com.sv', 'production'), true);
        assert.equal(isAllowedCorsOrigin('https://inventario-preview-evil.vercel.app', 'https://app.lil.com.sv', 'production'), false);

        const prevNodeEnv = process.env.NODE_ENV;
        const prevVercel = process.env.VERCEL;
        try {
            process.env.NODE_ENV = 'production';
            delete process.env.VERCEL;
            assert.equal(isAllowedCorsOrigin('https://inventario-preview-123.vercel.app', '', 'production'), false);
            process.env.NODE_ENV = 'development';
            process.env.VERCEL = '1';
            assert.equal(isAllowedCorsOrigin('https://inventario-preview-123.vercel.app', '', 'production'), false);
        } finally {
            if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
            if (prevVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = prevVercel;
        }

        // 2b. acquireTransaction libera la conexión si beginTransaction falla
        let releasedOnFailure = false;
        pool.getConnection = async () => ({
            beginTransaction: async () => { throw new Error('Connection lost'); },
            release: () => { releasedOnFailure = true; }
        });
        await assert.rejects(() => acquireTransaction(), /Connection lost/);
        assert.equal(releasedOnFailure, true, 'acquireTransaction debe liberar la conexión al fallar beginTransaction');

        // 2c. extractClientIp prefiere req.ip (anti-spoof X-Forwarded-For) y normaliza ::ffff:
        assert.equal(
            extractClientIp({
                ip: '::ffff:198.51.100.25',
                headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }
            }),
            '198.51.100.25'
        );

        // 2d. formatSqlDateOnly extrae YYYY-MM-DD UTC en medianoche UTC sin desfase UTC-6 y preserva fechas locales
        assert.equal(formatSqlDateOnly(new Date('2026-09-25T00:00:00.000Z')), '2026-09-25');
        assert.equal(formatSqlDateOnly(new Date(2026, 0, 25, 22, 30, 0)), '2026-01-25');

        // 2e. checkEntityVersionConflict incluye stockUnits/stockPounds/stockBaskets cuando falta updated_at
        const stockConflict = checkEntityVersionConflict(
            { body: { baseVersion: { stockUnits: 10, stockPounds: 50, stockBaskets: 2 } }, headers: {} },
            { id: 'p1', stockUnits: 10, stockPounds: 48.5, stockBaskets: 2 }
        );
        assert.equal(stockConflict?.conflict, true);
        const noStockConflict = checkEntityVersionConflict(
            { body: { baseVersion: { stockUnits: 10, stockPounds: 50, stockBaskets: 2 } }, headers: {} },
            { id: 'p1', stockUnits: 10, stockPounds: 50, stockBaskets: 2 }
        );
        assert.equal(noStockConflict, null);

        // 2f. Verificación estructural de api/index.js, db.js y .env.example
        const apiSrc = fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8');
        const dbSrc = fs.readFileSync(path.join(ROOT, 'server/db.js'), 'utf8');
        const envExampleSrc = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
        assert.match(apiSrc, /exposedHeaders:/);
        assert.match(apiSrc, /X-Attachment-Total-Bytes/);
        assert.match(apiSrc, /X-Total-Count/);
        assert.match(apiSrc, /SIGTERM/);
        assert.match(apiSrc, /SIGINT/);
        assert.ok(!apiSrc.includes('isStalePendingIdempotencyRow'), 'No debe quedar comparación JS de reloj para locks pendientes');
        assert.match(dbSrc, /queueLimit:\s*50/);
        assert.match(dbSrc, /pool\.on\('error'/);
        assert.match(envExampleSrc, /EMAIL_ENCRYPTION_KEY=/);
        assert.match(envExampleSrc, /EMAIL_ENCRYPTION_KEY_PREV=/);

        const apiFiles = fs.readdirSync(path.join(ROOT, 'api')).filter((f) => /\.(js|mjs|cjs|ts)$/i.test(f));
        assert.deepEqual(apiFiles, ['index.js'], 'api/ debe contener únicamente index.js');
    });

    it('3. Migración 011_enterprise_schema_integrity_and_reads formaliza tablas, columnas, deduplicación y UNIQUE via INFORMATION_SCHEMA', async () => {
        const mig011 = MIGRATIONS.find((m) => m.version === '011_enterprise_schema_integrity_and_reads');
        assert.ok(mig011, 'Migración 011 debe estar registrada en MIGRATIONS');

        const sqls = [];
        await mig011.run({
            query: async (sql) => {
                sqls.push(sql);
                if (sql.includes('SHOW COLUMNS')) return [[]];
                if (sql.includes('INFORMATION_SCHEMA.STATISTICS')) return [[]];
                return [{ affectedRows: 1 }];
            }
        });

        assert.ok(sqls.some((s) => s.includes('ALTER TABLE products ADD COLUMN updated_at')));
        assert.ok(sqls.some((s) => s.includes('ALTER TABLE movements ADD COLUMN updated_at')));
        assert.ok(sqls.some((s) => s.includes('ALTER TABLE inventory_adjustments ADD COLUMN effectiveDate')));
        assert.ok(sqls.some((s) => s.includes('CREATE TABLE IF NOT EXISTS system_config')));
        assert.ok(sqls.some((s) => s.includes("VALUES ('contract_rates'")));
        assert.ok(sqls.some((s) => s.includes('CREATE TABLE IF NOT EXISTS audit_logs')));
        assert.ok(sqls.some((s) => s.includes('CREATE TABLE IF NOT EXISTS idempotency_keys')));
        assert.ok(sqls.some((s) => s.includes('ALTER TABLE idempotency_keys ADD COLUMN request_hash')));
        assert.ok(sqls.some((s) => s.includes('CREATE TABLE IF NOT EXISTS sync_tombstones')));
        assert.ok(sqls.some((s) => s.includes('CREATE TABLE IF NOT EXISTS notification_reads')));
        assert.ok(sqls.some((s) => s.includes('DELETE u1 FROM user_email_accounts u1')));
        assert.ok(sqls.some((s) => s.includes('CREATE UNIQUE INDEX uq_user_email_accounts_userId')));
        assert.ok(sqls.some((s) => s.includes('CREATE UNIQUE INDEX uq_user_email_accounts_email')));
    });

    it('4. Auth & Security: anti-escalación de rol propio/elevado, reasignación email limpia credenciales, sesiones 24h+isIdle, notificaciones per-user', async () => {
        const putUser = getRouteLayer('/users/:id', 'put').route.stack.at(-1).handle;
        const putPerms = getRouteLayer('/users/:id/permissions', 'put').route.stack.at(-1).handle;
        const getSessions = getRouteLayer('/active-sessions', 'get').route.stack.at(-1).handle;
        const delSession = getRouteLayer('/active-sessions/:id', 'delete').route.stack.at(-1).handle;
        const getRolesLayer = getRouteLayer('/roles', 'get');
        const getUsersLayer = getRouteLayer('/users', 'get');
        const postLog = getRouteLayer('/system-logs', 'post').route.stack.at(-1).handle;
        const postNotif = getRouteLayer('/notifications', 'post').route.stack.at(-1).handle;
        const getNotif = getRouteLayer('/notifications', 'get').route.stack.at(-1).handle;
        const readAllNotif = getRouteLayer('/notifications/read-all', 'put').route.stack.at(-1).handle;

        // 4a. No-admin intentando cambiar su propio role_id -> 403
        pool.query = async (sql) => {
            if (sql.includes('SELECT id, username, role, isActive FROM users WHERE id = ?')) {
                return [[{ id: 12, username: 'sup12', role: 'user', isActive: 1 }]];
            }
            if (sql.includes('SELECT email, role_id FROM users WHERE id = ?')) {
                return [[{ email: null, role_id: 2 }]];
            }
            return [[]];
        };
        const resSelfRole = createMockRes();
        await putUser(
            {
                params: { id: '12' },
                body: { username: 'sup12', role_id: 3 },
                user: { id: 12, username: 'sup12', role: 'user' }
            },
            resSelfRole
        );
        assert.equal(resSelfRole.state.status, 403);

        // 4b. No-admin intentando asignar un rol con settings.edit o summary2.delete -> 403
        pool.query = async (sql) => {
            if (sql.includes('SELECT id, username, role, isActive FROM users WHERE id = ?')) {
                return [[{ id: 20, username: 'op20', role: 'user', isActive: 1 }]];
            }
            if (sql.includes('FROM roles WHERE id = ?')) {
                return [[{ id: 9, name: 'Especial', permissions: JSON.stringify({ summary2: { delete: true } }) }]];
            }
            return [[]];
        };
        const resElevated = createMockRes();
        await putUser(
            {
                params: { id: '20' },
                body: { username: 'op20', role_id: 9 },
                user: { id: 12, username: 'sup12', role: 'user' }
            },
            resElevated
        );
        assert.equal(resElevated.state.status, 403);

        // 4c. Reasignación de correo (old@corp.com -> new@corp.com) borra user_email_accounts dentro de transacción
        const reassignQueries = [];
        pool.getConnection = async () => ({
            beginTransaction: async () => {},
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
            query: async (sql, params) => {
                reassignQueries.push({ sql, params });
                if (sql.includes('SELECT id, username, role, isActive FROM users WHERE id = ?')) {
                    return [[{ id: 20, username: 'op20', role: 'user', isActive: 1 }]];
                }
                if (sql.includes('SELECT email, role_id FROM users WHERE id = ?')) {
                    return [[{ email: 'old@corp.com', role_id: 2 }]];
                }
                if (sql.includes('LOWER(email) = LOWER(?)')) return [[]];
                return [{ affectedRows: 1 }];
            }
        });
        const resReassign = createMockRes();
        await putUser(
            {
                params: { id: '20' },
                body: { username: 'op20', email: 'new@corp.com', role: 'user', isActive: 1 },
                user: { id: 1, username: 'admin', role: 'admin' }
            },
            resReassign
        );
        assert.equal(resReassign.state.status, 200);
        assert.ok(
            reassignQueries.some((q) => q.sql.includes('DELETE FROM user_email_accounts WHERE userId = ?')),
            'Reasignar correo debe eliminar cuenta IMAP/SMTP previa en vez de conservar password/auth_username'
        );
        assert.ok(
            !reassignQueries.some((q) => q.sql.includes('UPDATE user_email_accounts SET email')),
            'No debe ejecutar UPDATE de email sobre credenciales viejas'
        );
        pool.getConnection = origGetConnection;

        // 4d. PUT /users/:id/permissions retorna 404 si affectedRows === 0
        pool.query = async () => [{ affectedRows: 0 }];
        const resPerm404 = createMockRes();
        await putPerms(
            { params: { id: '9999' }, body: { permissions: {} }, user: { id: 1, username: 'admin', role: 'admin' } },
            resPerm404
        );
        assert.equal(resPerm404.state.status, 404);

        // 4e. GET /active-sessions usa TTL 24h y retorna isIdle booleano; DELETE /active-sessions/:id bloquea revocar admin por no-admin y retorna 404 si no existe
        let activeSessSql = '';
        pool.query = async (sql) => {
            activeSessSql = sql;
            return [[{ id: 's1', userId: 2, username: 'op', last_activity: '2026-12-29 10:00:00', isIdle: 1 }]];
        };
        const resSessList = createMockRes();
        await getSessions({ user: { id: 1, role: 'admin' } }, resSessList);
        assert.match(activeSessSql, /INTERVAL 24 HOUR/);
        assert.equal(resSessList.state.body[0].isIdle, true);

        pool.query = async () => [[]];
        const resSess404 = createMockRes();
        await delSession({ params: { id: 'missing-sess' }, user: { id: 1, role: 'admin' } }, resSess404);
        assert.equal(resSess404.state.status, 404);

        pool.query = async (sql) => {
            if (sql.includes('FROM active_sessions s')) {
                return [[{ id: 'admin-sess', userId: 1, username: 'admin', targetRole: 'admin' }]];
            }
            return [{ affectedRows: 1 }];
        };
        const resSess403 = createMockRes();
        await delSession({ params: { id: 'admin-sess' }, user: { id: 5, username: 'sec', role: 'user' } }, resSess403);
        assert.equal(resSess403.state.status, 403);

        // 4f. GET /roles y GET /users devuelven proyecciones mínimas para usuarios con security-access: view
        const rolesMw = getRolesLayer.route.stack[0].handle;
        const rolesHandler = getRolesLayer.route.stack.at(-1).handle;
        let rolesNext = false;
        rolesMw(
            { user: { id: 8, role: 'user', permissions: { 'security-access': { view: true } } } },
            createMockRes(),
            () => { rolesNext = true; }
        );
        assert.equal(rolesNext, true);
        pool.query = async () => [[{ id: 2, name: 'Almacenista', description: 'Secreta', permissions: '{"products":{"view":true}}' }]];
        const resMinRoles = createMockRes();
        await rolesHandler({ user: { id: 8, role: 'user', permissions: { 'security-access': { view: true } } } }, resMinRoles);
        assert.deepEqual(resMinRoles.state.body, [{ id: 2, name: 'Almacenista' }]);

        const usersMw = getUsersLayer.route.stack[0].handle;
        const usersHandler = getUsersLayer.route.stack.at(-1).handle;
        let usersNext = false;
        usersMw(
            { user: { id: 8, role: 'user', permissions: { 'security-access': { view: true } } } },
            createMockRes(),
            () => { usersNext = true; }
        );
        assert.equal(usersNext, true);
        pool.query = async () => [[{
            id: 2,
            username: 'bodega',
            email: 'privado@corp.com',
            accountEmail: 'privado@corp.com',
            role: 'user',
            role_id: 2,
            roleName: 'Almacenista',
            isActive: 1,
            permissions: null,
            rolePermissions: '{"products":{"view":true}}',
            last_login: '2026-12-29'
        }]];
        const resMinUsers = createMockRes();
        await usersHandler({ user: { id: 8, role: 'user', permissions: { 'security-access': { view: true } } } }, resMinUsers);
        assert.equal('email' in resMinUsers.state.body[0], false, 'Vista mínima de /users no debe exponer correos');
        assert.equal(resMinUsers.state.body[0].username, 'bodega');

        // 4g. POST /system-logs normaliza módulos desconocidos a 'system'
        let loggedModule = null;
        pool.query = async (sql, params) => {
            if (sql.includes('INSERT INTO system_logs')) loggedModule = params[4];
            return [{ affectedRows: 1 }];
        };
        const resClientLog = createMockRes();
        await postLog(
            {
                body: { action: 'EXPORT_PDF', module: 'modulo-inyectado-malicioso', details: 'test' },
                user: { id: 5, username: 'op5', role: 'user' },
                headers: {}
            },
            resClientLog
        );
        assert.equal(resClientLog.state.status, 200);
        assert.equal(loggedModule, 'system');

        // 4h. Notificaciones: POST valida campos y audita; GET devuelve ISO-8601 UTC; read-all transaccional usa notification_reads
        const resBadNotif = createMockRes();
        await postNotif(
            { body: { title: 'Aviso', message: 'Hola', type: 'critical_invalid' }, user: { id: 1, username: 'admin', role: 'admin' } },
            resBadNotif
        );
        assert.equal(resBadNotif.state.status, 400);

        const notifAudits = [];
        pool.query = async (sql, params) => {
            if (sql.includes('INSERT INTO system_logs')) notifAudits.push(params[3]);
            return [{ affectedRows: 1 }];
        };
        const resOkNotif = createMockRes();
        await postNotif(
            { body: { title: 'Mantenimiento', message: 'Ventana 22:00', type: 'warning' }, user: { id: 1, username: 'admin', role: 'admin' } },
            resOkNotif
        );
        assert.equal(resOkNotif.state.status, 200);
        assert.ok(notifAudits.includes('CREATE_NOTIFICATION'));

        pool.query = async () => [[{
            id: 'n-broadcast-1',
            userId: null,
            title: 'Global',
            message: 'Msg',
            type: 'info',
            isRead: 1,
            created_at: '2026-12-29 14:30:00'
        }]];
        const resGetNotif = createMockRes();
        await getNotif({ user: { id: 15, role: 'user' } }, resGetNotif);
        assert.equal(resGetNotif.state.body[0].date, '2026-12-29T14:30:00.000Z');

        const txNotifSqls = [];
        pool.getConnection = async () => ({
            beginTransaction: async () => {},
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
            query: async (sql) => {
                txNotifSqls.push(sql);
                return [{ affectedRows: 1 }];
            }
        });
        const resReadAllTx = createMockRes();
        await readAllNotif({ user: { id: 15, username: 'op15', role: 'user' } }, resReadAllTx);
        assert.equal(resReadAllTx.state.status, 200);
        assert.ok(txNotifSqls.some((s) => s.includes('INSERT IGNORE INTO notification_reads')));
        assert.ok(txNotifSqls.some((s) => s.includes('UPDATE notifications SET isRead = 1 WHERE userId = ?')));
    });

    it('5. Bootstrap & Sync: filtra tombstones por RBAC, omite dte_payload, usa fecha El Salvador, expone recentFailedLogins y restringe contractRates', async () => {
        const bootstrapHandler = getRouteLayer('/bootstrap', 'get').route.stack.at(-1).handle;
        const syncHandler = getRouteLayer('/sync/changes', 'get').route.stack.at(-1).handle;

        const bootQueries = [];
        pool.query = async (sql, params) => {
            bootQueries.push({ sql, params });
            if (sql.includes('LOGIN_FAILED')) return [[{ total: 4 }]];
            return [[]];
        };

        // 5a. Usuario admin con movementDays=30 recibe recentFailedLogins y no usa CURDATE()
        const resBootAdmin = createMockRes();
        await bootstrapHandler(
            { query: { movementDays: '30' }, user: { id: 1, username: 'admin', role: 'admin' } },
            resBootAdmin
        );
        assert.equal(resBootAdmin.state.body.recentFailedLogins, 4);
        assert.ok(
            !bootQueries.some((q) => q.sql.includes('CURDATE()')),
            '/bootstrap no debe usar MySQL CURDATE() para movementDays'
        );

        // 5b. Usuario sin permisos de movimientos/resúmenes/cortes/settings recibe contractRates={} y recentFailedLogins=0
        const resBootLimited = createMockRes();
        await bootstrapHandler(
            {
                query: {},
                user: { id: 9, username: 'lector_manual', role: 'user', permissions: { 'security-manual': { view: true } } }
            },
            resBootLimited
        );
        assert.deepEqual(resBootLimited.state.body.contractRates, {});
        assert.equal(resBootLimited.state.body.recentFailedLogins, 0);

        // 5c. /sync/changes filtra sync_tombstones por permiso y elimina dte_payload de dailyCuts/insuranceCuts
        pool.query = async (sql) => {
            if (sql.includes('FROM sync_tombstones')) {
                return [[
                    { entity_type: 'products', entity_id: 'p-1' },
                    { entity_type: 'dailyCuts', entity_id: 'dc-secret' },
                    { entity_type: 'insuranceCuts', entity_id: 'ic-secret' }
                ]];
            }
            if (sql.includes('FROM daily_cuts')) {
                return [[{
                    id: 'dc-1',
                    startDate: '2026-12-01',
                    endDate: '2026-12-10',
                    congeladosData: '[]',
                    preparadosData: '[]',
                    servicesData: '[]',
                    totalsData: '{}',
                    dte_payload: '{"secret":true}'
                }]];
            }
            if (sql.includes('FROM insurance_cuts')) {
                return [[{
                    id: 'ic-1',
                    cutoffDate: '2026-12-10',
                    rowsData: '[]',
                    totalsData: '{}',
                    dte_payload: '{"secret":true}'
                }]];
            }
            return [[]];
        };

        const resSyncRestricted = createMockRes();
        await syncHandler(
            {
                query: { since: new Date(Date.now() - 60000).toISOString() },
                user: { id: 5, role: 'user', permissions: { products: { view: true } } }
            },
            resSyncRestricted
        );
        assert.deepEqual(resSyncRestricted.state.body.deletions.products, ['p-1']);
        assert.deepEqual(resSyncRestricted.state.body.deletions.dailyCuts, []);
        assert.deepEqual(resSyncRestricted.state.body.deletions.insuranceCuts, []);

        const resSyncAdmin = createMockRes();
        await syncHandler(
            {
                query: { since: new Date(Date.now() - 60000).toISOString() },
                user: { id: 1, role: 'admin' }
            },
            resSyncAdmin
        );
        assert.equal('dte_payload' in resSyncAdmin.state.body.changes.dailyCuts[0], false);
        assert.equal('dte_payload' in resSyncAdmin.state.body.changes.insuranceCuts[0], false);
    });

    it('6. Products, Movements, Config & System: tombstones, narrow SKU lock, effectiveDate, query validation, 404/409, consistent backup & sanitized restore', async () => {
        const postProd = getRouteLayer('/products', 'post').route.stack.at(-1).handle;
        const bulkSync = getRouteLayer('/products/bulk-sync', 'post').route.stack.at(-1).handle;
        const delProd = getRouteLayer('/products/:id', 'delete').route.stack.at(-1).handle;
        const postAdj = getRouteLayer('/inventory-adjustments', 'post').route.stack.at(-1).handle;
        const getMov = getRouteLayer('/movements', 'get').route.stack.at(-1).handle;
        const postMov = getRouteLayer('/movements', 'post').route.stack.at(-1).handle;
        const putCat = getRouteLayer('/config/categories/:name', 'put').route.stack.at(-1).handle;
        const delCat = getRouteLayer('/config/categories/:name', 'delete').route.stack.at(-1).handle;
        const delDoc = getRouteLayer('/config/document-types/:name', 'delete').route.stack.at(-1).handle;
        const getSettingsLayer = getRouteLayer('/settings', 'get');
        const delVersion = getRouteLayer('/versions/:id', 'delete').route.stack.at(-1).handle;
        const getBackup = getRouteLayer('/system/backup', 'get').route.stack.at(-1).handle;
        const postRestore = getRouteLayer('/system/restore', 'post').route.stack.at(-1).handle;

        const adminUser = { id: 1, username: 'admin', role: 'admin' };

        // 6a. POST /products limpia sync_tombstones y devuelve updated_at
        const prodQueries = [];
        pool.query = async (sql, params) => {
            prodQueries.push({ sql, params });
            if (sql.includes('SELECT updated_at FROM products')) {
                return [[{ updated_at: '2026-12-29T18:00:00.000Z' }]];
            }
            return [{ affectedRows: 1 }];
        };
        const resPostProd = createMockRes();
        await postProd(
            { body: { id: 'p-recreate', sku: 'SKU-NEW', description: 'Pollo', price: 2.5 }, user: adminUser },
            resPostProd
        );
        assert.equal(resPostProd.state.status, 200);
        assert.equal(resPostProd.state.body.updated_at, '2026-12-29T18:00:00.000Z');
        assert.ok(prodQueries.some((q) => q.sql.includes("DELETE FROM sync_tombstones WHERE entity_type = 'products'")));

        // 6b. POST /products/bulk-sync bloquea solo SKUs afectados (WHERE sku IN (?) FOR UPDATE)
        const bulkSqls = [];
        pool.getConnection = async () => ({
            beginTransaction: async () => {},
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
            query: async (sql) => {
                bulkSqls.push(sql);
                if (sql.includes('FROM products WHERE sku IN')) {
                    return [[{ id: 'p1', sku: 'SKU-1', description: 'Old', price: 1, category: 'Congelados' }]];
                }
                return [{ affectedRows: 1 }];
            }
        });
        const resBulk = createMockRes();
        await bulkSync({ body: { items: [{ sku: 'SKU-1', price: 3.5 }] }, user: adminUser }, resBulk);
        assert.equal(resBulk.state.status, 200);
        assert.ok(bulkSqls.some((s) => s.includes('WHERE sku IN (?) FOR UPDATE')));
        assert.ok(!bulkSqls.some((s) => s.includes('NULLIF(?, "")')));

        // 6c. DELETE /products/:id ejecuta eliminación + tombstone dentro de una transacción
        let delProdCommitted = false;
        const delProdSqls = [];
        pool.getConnection = async () => ({
            beginTransaction: async () => {},
            commit: async () => { delProdCommitted = true; },
            rollback: async () => {},
            release: () => {},
            query: async (sql) => {
                delProdSqls.push(sql);
                if (sql.includes('SELECT sku, description FROM products')) return [[{ sku: 'SKU-DEL', description: 'X' }]];
                return [{ affectedRows: 1 }];
            }
        });
        const resDelProd = createMockRes();
        await delProd({ params: { id: 'p-del' }, user: adminUser }, resDelProd);
        assert.equal(resDelProd.state.status, 200);
        assert.equal(delProdCommitted, true);
        assert.ok(delProdSqls.some((s) => s.includes('INSERT INTO sync_tombstones')));

        // 6d. POST /inventory-adjustments persiste effectiveDate
        let adjInsertSql = '';
        let adjInsertParams = [];
        pool.getConnection = async () => ({
            beginTransaction: async () => {},
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
            query: async (sql, params) => {
                if (sql.includes('FROM daily_cuts') || sql.includes('FROM insurance_cuts')) return [[]];
                if (sql.includes('FROM products WHERE id = ?')) {
                    return [[{ id: 'p1', sku: 'SKU-1', stockUnits: 10, stockPounds: 50, stockBaskets: 2 }]];
                }
                if (sql.includes('INSERT INTO inventory_adjustments')) {
                    adjInsertSql = sql;
                    adjInsertParams = params;
                }
                return [{ affectedRows: 1 }];
            }
        });
        const resAdj = createMockRes();
        await postAdj(
            {
                body: { productId: 'p1', stockUnits: 12, stockPounds: 55, stockBaskets: 2, reason: 'Conteo mensual', effectiveDate: '2026-12-28' },
                headers: {},
                user: adminUser
            },
            resAdj
        );
        assert.equal(resAdj.state.status, 200);
        assert.match(adjInsertSql, /effectiveDate/);
        assert.equal(adjInsertParams.at(-1), '2026-12-28');
        assert.equal(resAdj.state.body.adjustment.effectiveDate, '2026-12-28');

        // 6e. GET /movements valida startDate/endDate con 400; POST /movements valida timeStart/timeEnd con 400
        const resBadStart = createMockRes();
        await getMov({ query: { startDate: '2026-13-45' }, user: adminUser }, resBadStart);
        assert.equal(resBadStart.state.status, 400);

        const resBadTime = createMockRes();
        await postMov(
            {
                body: {
                    id: 'm-bad-time',
                    type: 'in',
                    date: '2026-12-28',
                    timeStart: '25:99',
                    items: [{ productId: 'p1', qtyUnits: 1, qtyPounds: 5, qtyBaskets: 0 }]
                },
                user: adminUser
            },
            resBadTime
        );
        assert.equal(resBadTime.state.status, 400);

        // 6f. config.js: 404 en actualización/eliminación inexistente, 409 en categoría/docType en uso, GET /settings accesible sin requirePermission
        pool.getConnection = origGetConnection;
        pool.query = async () => [{ affectedRows: 0 }];
        const resCat404 = createMockRes();
        await putCat({ params: { name: 'Inexistente' }, body: { unit_type: 'pounds' }, user: adminUser }, resCat404);
        assert.equal(resCat404.state.status, 404);

        const resVer404 = createMockRes();
        await delVersion({ params: { id: 'missing-v' }, user: adminUser }, resVer404);
        assert.equal(resVer404.state.status, 404);

        pool.query = async (sql) => {
            if (sql.includes('FROM products WHERE category')) return [[{ cnt: 3 }]];
            if (sql.includes('FROM movements WHERE refType')) return [[{ cnt: 2 }]];
            return [{ affectedRows: 1 }];
        };
        const resCat409 = createMockRes();
        await delCat({ params: { name: 'Congelados' }, user: adminUser }, resCat409);
        assert.equal(resCat409.state.status, 409);

        const resDoc409 = createMockRes();
        await delDoc({ params: { name: 'Factura' }, user: adminUser }, resDoc409);
        assert.equal(resDoc409.state.status, 409);

        assert.equal(getSettingsLayer.route.stack.length, 1, 'GET /settings debe estar abierto a cualquier usuario autenticado (sin requirePermission)');

        // 6g. GET /system/backup usa START TRANSACTION WITH CONSISTENT SNAPSHOT (read-only)
        const backupSqls = [];
        pool.getConnection = async () => ({
            query: async (sql) => {
                backupSqls.push(sql);
                return [[]];
            },
            release: () => {}
        });
        pool.query = async () => [{ affectedRows: 1 }];
        const resBackup = createMockRes();
        await getBackup({ user: adminUser }, resBackup);
        assert.equal(resBackup.state.status, 200);
        assert.ok(backupSqls.includes('SET TRANSACTION READ ONLY'));
        assert.ok(backupSqls.includes('START TRANSACTION WITH CONSISTENT SNAPSHOT'));
        assert.ok(backupSqls.includes('COMMIT'));
        assert.ok(resBackup.state.body.meta && resBackup.state.body.data && resBackup.state.body.tables);

        // 6h. POST /system/restore: rechaza SSRF en email_global_settings, sanitiza XSS, preserva created_at en cortes, limpia tombstones/idempotency y usa UTC_TIMESTAMP(3)
        assert.equal(formatSqlDateTime('2026-05-15 12:00:00'), '2026-05-15 12:00:00');
        assert.equal(formatSqlDateTime('2026-05-15T06:00:00-06:00'), '2026-05-15 12:00:00');

        const resRestoreSsrf = createMockRes();
        await postRestore(
            {
                user: adminUser,
                body: {
                    data: {
                        products: [],
                        system_config: [{
                            config_key: 'email_global_settings',
                            config_value: { defaultImapHost: '127.0.0.1', defaultSmtpHost: 'mail.sipesv.com' }
                        }]
                    }
                }
            },
            resRestoreSsrf
        );
        assert.equal(resRestoreSsrf.state.status, 400);

        const restoreSqls = [];
        pool.getConnection = async () => ({
            beginTransaction: async () => {},
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
            query: async (sql, params) => {
                restoreSqls.push({ sql, params });
                if (sql.includes('UTC_TIMESTAMP(3)')) return [[{ nowUtc: '2026-12-29 20:00:00.123' }]];
                return [{ affectedRows: 1 }];
            }
        });
        const resRestoreOk = createMockRes();
        await postRestore(
            {
                user: adminUser,
                body: {
                    data: {
                        products: [{ id: 'p1', sku: 'S1' }],
                        daily_cuts: [{ id: 'dc1', startDate: '2026-12-01', endDate: '2026-12-10', created_at: '2026-12-11 08:00:00' }],
                        insurance_cuts: [{ id: 'ic1', cutoffDate: '2026-12-10', created_at: '2026-12-11 09:00:00' }],
                        system_config: [{
                            config_key: 'email_global_settings',
                            config_value: {
                                defaultImapHost: 'box5644.bluehost.com',
                                defaultSmtpHost: 'box5644.bluehost.com',
                                defaultSignatureHtml: '<p>Firma</p><script>alert(1)</script><img src=x onerror=alert(2)>'
                            }
                        }]
                    }
                }
            },
            resRestoreOk
        );
        assert.equal(resRestoreOk.state.status, 200);
        const dailyInsert = restoreSqls.find((q) => q.sql.includes('INSERT INTO daily_cuts'));
        const insInsert = restoreSqls.find((q) => q.sql.includes('INSERT INTO insurance_cuts'));
        const emailCfgInsert = restoreSqls.find((q) => q.sql.includes('INSERT INTO system_config') && !q.sql.includes('last_restore_at'));
        const lastRestoreInsert = restoreSqls.find((q) => q.sql.includes('last_restore_at'));
        assert.match(dailyInsert.sql, /created_at/);
        assert.ok(dailyInsert.params.includes('2026-12-11 08:00:00'));
        assert.match(insInsert.sql, /created_at/);
        assert.ok(insInsert.params.includes('2026-12-11 09:00:00'));
        assert.ok(restoreSqls.some((q) => q.sql.includes('DELETE FROM sync_tombstones')));
        assert.ok(restoreSqls.some((q) => q.sql.includes('DELETE FROM idempotency_keys')));
        assert.ok(restoreSqls.some((q) => q.sql.includes('SELECT UTC_TIMESTAMP(3)')));
        assert.match(lastRestoreInsert.params[0], /2026-12-29T20:00:00\.123Z/);
        assert.doesNotMatch(emailCfgInsert.params[1], /<script|onerror=/i);

        // 6i. ANSI_QUOTES: cero literales SQL con comillas dobles en archivos de rutas de Worker A
        const ownedRouteFiles = [
            'server/routes/authAndSecurity.js',
            'server/routes/bootstrap.js',
            'server/routes/products.js',
            'server/routes/movements.js',
            'server/routes/config.js',
            'server/routes/system.js'
        ];
        for (const rel of ownedRouteFiles) {
            const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
            assert.doesNotMatch(content, /role\s*=\s*"admin"|NULLIF\(\?,\s*""\)|DATE_FORMAT\([^)]*"%Y/, `${rel} no debe contener literales SQL con comillas dobles`);
        }
    });
});
