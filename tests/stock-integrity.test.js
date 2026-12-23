import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../server/db.js';
import app from '../api/index.js';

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

describe('Integridad de Stock y Validación de Movimientos (Rutas Reales)', () => {
    it('POST /movements rechaza salida con strictStock=true cuando la cantidad solicitada supera existencias', async () => {
        const handler = getRouteHandler('/movements', 'post');
        const originalGetConnection = pool.getConnection;
        let rolledBack = false;

        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('FROM daily_cuts') || sql.includes('FROM insurance_cuts')) return [[]];
                    if (sql.includes('FROM products WHERE id IN')) {
                        return [[{ id: 'prod-1', sku: 'POLLO-ENTERO', description: 'Pollo', stockUnits: 5, stockPounds: 25.5, stockBaskets: 2 }]];
                    }
                    return [[]];
                },
                rollback: async () => { rolledBack = true; },
                commit: async () => {},
                release: () => {}
            });

            const res = createMockRes();
            await handler(
                {
                    body: {
                        id: 'mov-out-over',
                        type: 'out',
                        date: '2026-12-09',
                        strictStock: true,
                        items: [{ productId: 'prod-1', qtyUnits: 10, qtyPounds: 10, qtyBaskets: 1 }]
                    },
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                res
            );

            assert.equal(res.state.status, 400);
            assert.match(res.state.body.error, /Stock insuficiente/);
            assert.match(res.state.body.error, /POLLO-ENTERO/);
            assert.equal(rolledBack, true);
        } finally {
            pool.getConnection = originalGetConnection;
        }
    });

    it('POST /movements permite salida cuando hay suficiente stock disponible y aplica actualización transaccional', async () => {
        const handler = getRouteHandler('/movements', 'post');
        const originalGetConnection = pool.getConnection;
        let committed = false;

        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('FROM daily_cuts') || sql.includes('FROM insurance_cuts')) return [[]];
                    if (sql.includes('FROM products WHERE id IN')) {
                        return [[{ id: 'prod-1', sku: 'POLLO-ENTERO', description: 'Pollo', stockUnits: 20, stockPounds: 100.0, stockBaskets: 10 }]];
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
                    body: {
                        id: 'mov-out-ok',
                        type: 'out',
                        date: '2026-12-09',
                        strictStock: true,
                        items: [{ productId: 'prod-1', qtyUnits: 5, qtyPounds: 25.0, qtyBaskets: 2 }]
                    },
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

    it('POST /movements rechaza cantidades negativas, cero, decimales en unidades/cestas y servicios negativos', async () => {
        const handler = getRouteHandler('/movements', 'post');

        const cases = [
            {
                name: 'negativas',
                body: { id: 'm1', type: 'in', date: '2026-12-09', items: [{ productId: 'prod-1', qtyUnits: -5, qtyPounds: 10, qtyBaskets: 1 }] }
            },
            {
                name: 'cero',
                body: { id: 'm2', type: 'in', date: '2026-12-09', items: [{ productId: 'prod-1', qtyUnits: 0, qtyPounds: 0, qtyBaskets: 0 }] }
            },
            {
                name: 'unidades no enteras',
                body: { id: 'm3', type: 'in', date: '2026-12-09', items: [{ productId: 'prod-1', qtyUnits: 2.5, qtyPounds: 10, qtyBaskets: 1 }] }
            },
            {
                name: 'servicio negativo',
                body: {
                    id: 'm4',
                    type: 'in',
                    date: '2026-12-09',
                    items: [{ productId: 'prod-1', qtyUnits: 5, qtyPounds: 10, qtyBaskets: 1 }],
                    services: [{ description: 'Test', value: -15 }]
                }
            }
        ];

        for (const c of cases) {
            const res = createMockRes();
            await handler({ body: c.body, user: { id: 1, username: 'admin', role: 'admin' } }, res);
            assert.equal(res.state.status, 400, `Caso '${c.name}' debe rechazarse con 400`);
        }
    });

    it('POST /movements acumula múltiples líneas del mismo producto antes de validar stock disponible', async () => {
        const handler = getRouteHandler('/movements', 'post');
        const originalGetConnection = pool.getConnection;

        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('FROM daily_cuts') || sql.includes('FROM insurance_cuts')) return [[]];
                    if (sql.includes('FROM products WHERE id IN')) {
                        return [[{ id: 'prod-1', sku: 'POLLO-ENTERO', description: 'Pollo', stockUnits: 10, stockPounds: 50.0, stockBaskets: 5 }]];
                    }
                    return [[]];
                },
                rollback: async () => {},
                commit: async () => {},
                release: () => {}
            });

            const res = createMockRes();
            await handler(
                {
                    body: {
                        id: 'mov-out-dup',
                        type: 'out',
                        date: '2026-12-09',
                        strictStock: true,
                        items: [
                            { productId: 'prod-1', qtyUnits: 6, qtyPounds: 20.0, qtyBaskets: 2 },
                            { productId: 'prod-1', qtyUnits: 6, qtyPounds: 20.0, qtyBaskets: 2 }
                        ]
                    },
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                res
            );

            assert.equal(res.state.status, 400);
            assert.match(res.state.body.error, /Stock insuficiente/);
        } finally {
            pool.getConnection = originalGetConnection;
        }
    });

    it('DELETE /movements/:id impide con strictStock=true que revertir una entrada deje stock negativo', async () => {
        const handler = getRouteHandler('/movements/:id', 'delete');
        const originalGetConnection = pool.getConnection;
        let rolledBack = false;

        try {
            pool.getConnection = async () => ({
                beginTransaction: async () => {},
                query: async (sql) => {
                    if (sql.includes('FROM movements WHERE id')) {
                        return [[{ id: 'mov-in-1', type: 'in', date: '2026-12-09', dateStr: '2026-12-09' }]];
                    }
                    if (sql.includes('FROM daily_cuts') || sql.includes('FROM insurance_cuts')) return [[]];
                    if (sql.includes('FROM movement_items WHERE movementId')) {
                        return [[{ productId: 'prod-1', qtyUnits: 10, qtyPounds: 50, qtyBaskets: 5 }]];
                    }
                    if (sql.includes('FROM products WHERE id IN')) {
                        return [[{ id: 'prod-1', sku: 'POLLO-ENTERO', stockUnits: 2, stockPounds: 10, stockBaskets: 1 }]];
                    }
                    return [[]];
                },
                rollback: async () => { rolledBack = true; },
                commit: async () => {},
                release: () => {}
            });

            const res = createMockRes();
            await handler(
                {
                    params: { id: 'mov-in-1' },
                    query: { strictStock: 'true' },
                    body: {},
                    user: { id: 1, username: 'admin', role: 'admin' }
                },
                res
            );

            assert.equal(res.state.status, 400);
            assert.match(res.state.body.error, /negativo|insuficiente|no es posible eliminar/i);
            assert.equal(rolledBack, true);
        } finally {
            pool.getConnection = originalGetConnection;
        }
    });
});
