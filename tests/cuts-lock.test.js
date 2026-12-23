import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../server/db.js';
import app from '../api/index.js';
import { checkLockedCuts } from '../server/utils/helpers.js';

const getRouteHandler = (routePath, method) => {
    const routerStack = app._router.stack
        .find(layer => layer.route?.path === '/api' || layer.name === 'router')
        ?.handle?.stack || [];
    const layer = routerStack.find(l => l.route?.path === routePath && l.route?.methods?.[method]);
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${routePath} debe existir`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
};

const createMockRes = () => {
    const state = { status: 200, body: null };
    return {
        state,
        status(code) { state.status = code; return this; },
        json(data) { state.body = data; return this; }
    };
};

describe('Protección y Bloqueo de Cortes (Cuts Lock Enforcement — Rutas Reales)', () => {
    it('checkLockedCuts bloquea fechas dentro de un corte diario cerrado y permite fechas fuera', async () => {
        const mockConn = {
            query: async (sql, params) => {
                if (sql.includes('FROM daily_cuts')) {
                    const targetDate = params[0];
                    if (targetDate >= '2026-09-01' && targetDate <= '2026-09-15') {
                        return [[{ id: 'c1', title: 'Corte Quincena 1 Septiembre', startDate: '2026-09-01', endDate: '2026-09-15' }]];
                    }
                    return [[]];
                }
                if (sql.includes('FROM insurance_cuts')) {
                    return [[]];
                }
                return [[]];
            }
        };

        const inside = await checkLockedCuts(mockConn, '2026-09-10');
        assert.ok(inside, 'Debe bloquear fecha interior del corte');
        assert.match(inside, /Corte Quincena 1 Septiembre/);

        const edgeEnd = await checkLockedCuts(mockConn, '2026-09-15');
        assert.ok(edgeEnd, 'Debe bloquear el día límite superior del corte');

        const outside = await checkLockedCuts(mockConn, '2026-09-16');
        assert.equal(outside, null, 'Debe permitir fecha posterior al cierre');
    });

    it('checkLockedCuts bloquea fechas cubiertas por un corte de póliza de seguro cerrado', async () => {
        const mockConn = {
            query: async (sql, params) => {
                if (sql.includes('FROM daily_cuts')) return [[]];
                if (sql.includes('FROM insurance_cuts')) {
                    const targetDate = params[0];
                    if (targetDate <= '2026-09-27') {
                        return [[{ id: 'ins-1', title: 'Seguro Septiembre 2026', cutoffDate: '2026-09-27' }]];
                    }
                    return [[]];
                }
                return [[]];
            }
        };

        const blocked = await checkLockedCuts(mockConn, '2026-09-20');
        assert.ok(blocked);
        assert.match(blocked, /Seguro Septiembre 2026/);

        const allowed = await checkLockedCuts(mockConn, '2026-09-28');
        assert.equal(allowed, null);
    });

    it('PUT /daily-cuts/:id rechaza con 409 cualquier modificación cuando el corte está bloqueado (incluso si intenta enviar isLocked: false)', async () => {
        const handler = getRouteHandler('/daily-cuts/:id', 'put');
        const originalGetConnection = pool.getConnection;
        let rolledBack = false;
        let released = false;

        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('SELECT * FROM daily_cuts WHERE id = ?')) {
                        return [[{ id: 'c1', title: 'Corte Final', isLocked: 1, dte_status: 'UNBILLED' }]];
                    }
                    throw new Error(`No debe ejecutar UPDATE en corte bloqueado: ${sql}`);
                },
                rollback: async () => { rolledBack = true; },
                commit: async () => {},
                release: () => { released = true; }
            });

            const res = createMockRes();
            await handler(
                {
                    params: { id: 'c1' },
                    body: { isLocked: false, congeladosData: '[{"sku":"NEW"}]' },
                    headers: {},
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                res
            );

            assert.equal(res.state.status, 409);
            assert.match(res.state.body.error, /bloqueado|lock-status/i);
            assert.equal(rolledBack, true);
            assert.equal(released, true);
        } finally {
            pool.getConnection = originalGetConnection;
        }
    });

    it('PUT /daily-cuts/:id permite actualizar únicamente tras desbloqueo explícito (isLocked = 0) y sin DTE emitido', async () => {
        const handler = getRouteHandler('/daily-cuts/:id', 'put');
        const originalGetConnection = pool.getConnection;
        let committed = false;

        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('SELECT * FROM daily_cuts WHERE id = ?')) {
                        return [[{
                            id: 'c1',
                            title: 'Corte Desbloqueado',
                            clientName: 'AVICOLA',
                            startDate: '2026-09-01',
                            endDate: '2026-09-15',
                            isLocked: 0,
                            dte_status: 'UNBILLED',
                            congeladosData: '[]',
                            preparadosData: '[]',
                            servicesData: '[]',
                            totalsData: '{}'
                        }]];
                    }
                    return [{ affectedRows: 1 }];
                },
                rollback: async () => {},
                commit: async () => { committed = true; },
                release: () => {}
            });

            const res = createMockRes();
            await handler(
                {
                    params: { id: 'c1' },
                    body: { title: 'Corte Editado' },
                    headers: {},
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                res
            );

            assert.equal(res.state.status, 200);
            assert.equal(res.state.body.success, true);
            assert.equal(committed, true);
        } finally {
            pool.getConnection = originalGetConnection;
        }
    });

    it('PUT /daily-cuts/:id/lock-status y DELETE /daily-cuts/:id bloquean cortes con DTE PRE_FACTURA o ACCEPTED', async () => {
        const lockHandler = getRouteHandler('/daily-cuts/:id/lock-status', 'put');
        const deleteHandler = getRouteHandler('/daily-cuts/:id', 'delete');
        const originalQuery = pool.query;

        try {
            pool.query = async (sql) => {
                if (sql.includes('FROM daily_cuts WHERE id = ?')) {
                    return [[{ id: 'c-dte', title: 'Corte Facturado', isLocked: 1, dte_status: 'PRE_FACTURA' }]];
                }
                return [[]];
            };

            const resLock = createMockRes();
            await lockHandler(
                { params: { id: 'c-dte' }, body: { isLocked: false }, user: { id: 1, username: 'admin', role: 'admin' } },
                resLock
            );
            assert.equal(resLock.state.status, 409);
            assert.match(resLock.state.body.error, /PRE_FACTURA|facturación SIPE/i);

            const resDel = createMockRes();
            await deleteHandler(
                { params: { id: 'c-dte' }, user: { id: 1, username: 'admin', role: 'admin' } },
                resDel
            );
            assert.equal(resDel.state.status, 409);
            assert.match(resDel.state.body.error, /PRE_FACTURA|facturación SIPE|emitido/i);
        } finally {
            pool.query = originalQuery;
        }
    });

    it('POST /movements rechaza fechas con hora incrustada (ej. 2026-09-15 00:00:01) para impedir bypass de checkLockedCuts', async () => {
        const handler = getRouteHandler('/movements', 'post');
        const res = createMockRes();

        await handler(
            {
                body: {
                    id: 'mov-bypass-date',
                    type: 'in',
                    date: '2026-09-15 00:00:01',
                    items: [{ productId: 'p1', qtyUnits: 1, qtyPounds: 5, qtyBaskets: 1 }]
                },
                user: { id: 1, username: 'admin', role: 'admin' }
            },
            res
        );

        assert.equal(res.state.status, 400);
        assert.match(res.state.body.error, /YYYY-MM-DD/);
    });
});
