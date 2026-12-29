import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../../server/db.js';
import { registerBillingRoutes } from '../../server/routes/billing.js';
import { registerCutRoutes } from '../../server/routes/cuts.js';
import {
  buildCutDtePayload,
  validateCutDtePayload,
  emitCutToSipe,
  reconcileCutEmission
} from '../../server/services/sipeBillingService.js';
import { round2, formatTimestampLocal } from '../../src/utils/formatUtils.js';
import { calculateStorageTotals, calculateSummary2Financials } from '../../src/utils/summary2Engine.js';
import { resolveServiceDetails } from '../../src/utils/contractRates.js';
import {
  exportMovimientos,
  exportCorteSeguro,
  exportCuadroClienteCuartoFrio,
  exportResumenCompleto,
  getXLSX
} from '../../src/utils/exportManager.js';
import { buildSummary2WordHtml } from '../../src/utils/summary2Exporters.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const findRouteHandlers = (router, method, routePath) => {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
  return layer.route.stack.map((s) => s.handle);
};

const invokeRoute = (handlers, rawReq) => new Promise((resolve, reject) => {
  const req = {
    method: 'POST',
    headers: {},
    query: {},
    params: {},
    body: {},
    ...rawReq
  };
  let statusCode = 200;
  let settled = false;
  const finish = (body) => {
    if (settled) return;
    settled = true;
    resolve({ statusCode, body, req });
  };
  const res = {
    statusCode: 200,
    setHeader() {},
    getHeader() { return undefined; },
    status(code) { statusCode = code; this.statusCode = code; return this; },
    json(payload) { finish(payload); return this; },
    send(payload) { finish(payload); return this; }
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

const decodeBase64Utf8 = (b64) => Buffer.from(b64, 'base64').toString('utf8');

describe('Enterprise Remediation — Cuts, Billing, SIPE & Exports (Worker B)', () => {
  const hadOwnQuery = Object.hasOwn(pool, 'query');
  const hadOwnGetConnection = Object.hasOwn(pool, 'getConnection');
  const origQuery = pool.query;
  const origGetConnection = pool.getConnection;

  afterEach(() => {
    if (hadOwnQuery) pool.query = origQuery;
    else delete pool.query;
    if (hadOwnGetConnection) pool.getConnection = origGetConnection;
    else delete pool.getConnection;
  });

  it('1. Billing RBAC: POST usa req.body.cutType (ignora req.query.cutType), fija req.billingCutType y no hace fallback a summary', async () => {
    const router = express.Router();
    registerBillingRoutes(router);

    const emitHandlers = findRouteHandlers(router, 'post', '/billing/emit');
    const previewHandlers = findRouteHandlers(router, 'post', '/billing/preview');
    const reconcileHandlers = findRouteHandlers(router, 'post', '/billing/reconcile/:cutId');

    // 1a. Bypass attempt: usuario solo con insurance.edit envía ?cutType=insurance con body.cutType='daily' -> 403
    const crossEmit = await invokeRoute(emitHandlers, {
      method: 'POST',
      query: { cutType: 'insurance' },
      body: { cutId: 'dc-1', cutType: 'daily' },
      user: {
        id: 21,
        username: 'seguro_only',
        role: 'user',
        permissions: { insurance: { view: true, edit: true }, summary2: { view: false, edit: false } }
      }
    });
    assert.equal(crossEmit.statusCode, 403);
    assert.equal(crossEmit.req.billingCutType, 'daily');

    // 1b. Bypass attempt: usuario solo con summary.edit=true pero summary2.edit=false -> 403
    const summaryFallback = await invokeRoute(emitHandlers, {
      method: 'POST',
      body: { cutId: 'dc-1', cutType: 'daily' },
      user: {
        id: 22,
        username: 'summary_only',
        role: 'user',
        permissions: { summary: { view: true, edit: true }, summary2: { view: true, edit: false } }
      }
    });
    assert.equal(summaryFallback.statusCode, 403);

    // 1c. POST /billing/preview también ignora query.cutType cuando contradice body.cutType
    const crossPreview = await invokeRoute(previewHandlers, {
      method: 'POST',
      query: { cutType: 'daily' },
      body: { cutId: 'ic-1', cutType: 'insurance' },
      user: {
        id: 23,
        username: 'daily_only',
        role: 'user',
        permissions: { summary2: { view: true }, insurance: { view: false } }
      }
    });
    assert.equal(crossPreview.statusCode, 403);
    assert.equal(crossPreview.req.billingCutType, 'insurance');

    // 1d. POST /billing/reconcile/:cutId exige rol admin (403 para no-admin)
    const nonAdminReconcile = await invokeRoute(reconcileHandlers, {
      method: 'POST',
      params: { cutId: 'dc-stuck' },
      body: { cutType: 'daily' },
      user: { id: 24, username: 'oper', role: 'user', permissions: { summary2: { view: true, edit: true } } }
    });
    assert.equal(nonAdminReconcile.statusCode, 403);

    // 1e. GET /billing/history preserva premiumRate = 0 sin forzarlo a 0.10
    const historyHandlers = findRouteHandlers(router, 'get', '/billing/history');
    pool.query = async (sql) => {
      if (sql.includes('FROM insurance_cuts')) {
        return [[{
          id: 'ins-zero',
          title: 'Seguro Tasa Cero',
          customerName: 'AVICOLA',
          warehouseName: 'LIL',
          startDate: '2026-10-01',
          cutoffDate: '2026-10-31',
          premiumRate: 0,
          isLocked: 1,
          totalsData: '{}',
          dte_status: 'PRE_FACTURA'
        }]];
      }
      return [[]];
    };
    const histRes = await invokeRoute(historyHandlers, {
      method: 'GET',
      query: {},
      user: { id: 1, username: 'admin', role: 'admin' }
    });
    assert.equal(histRes.statusCode, 200);
    assert.equal(histRes.body[0].premiumRate, 0);
  });

  it('2. SIPE Service: exige isLocked=1, bloquea forceReemit con sello/ACCEPTED, adquiere lock EMITTING antes de SELECT * y valida payload/reconciliación', async () => {
    // 2a. Rechaza corte desbloqueado con 409 CUT_NOT_LOCKED
    pool.query = async (sql) => {
      if (sql.includes('SHOW COLUMNS')) return [[{ Field: 'dte_status' }]];
      if (sql.includes('FROM daily_cuts WHERE id = ?')) {
        return [[{ id: 'dc-open', isLocked: 0, dte_status: 'UNBILLED' }]];
      }
      return [[]];
    };
    await assert.rejects(
      () => emitCutToSipe({ cutId: 'dc-open', cutType: 'daily', user: { id: 1, username: 'admin', role: 'admin' } }),
      (err) => err.statusCode === 409 && /Debes bloquear el corte antes de emitir el DTE en SIPE/i.test(err.message)
    );

    // 2b. Bloquea forceReemit cuando dte_sello_recepcion ya existe o estado es ACCEPTED/EMITTED
    pool.query = async (sql) => {
      if (sql.includes('SHOW COLUMNS')) return [[{ Field: 'dte_status' }]];
      if (sql.includes('FROM daily_cuts WHERE id = ?')) {
        return [[{
          id: 'dc-accepted',
          isLocked: 1,
          dte_status: 'ACCEPTED',
          dte_sello_recepcion: '2026ABCD1234SELLO',
          dte_numero_control: 'DTE-03-S001P001-000000000000099'
        }]];
      }
      return [[]];
    };
    await assert.rejects(
      () => emitCutToSipe({
        cutId: 'dc-accepted',
        cutType: 'daily',
        options: { forceReemit: true },
        user: { id: 1, username: 'admin', role: 'admin' }
      }),
      (err) => err.statusCode === 409 && err.code === 'ALREADY_EMITTED'
    );

    // 2c. Orden atómico: UPDATE dte_status = 'EMITTING' WHERE id = ? AND isLocked = 1 ocurre ANTES de SELECT * final, y revierte a UNBILLED ante fallo pre-transmisión
    const queryOrder = [];
    pool.query = async (sql, params) => {
      if (sql.includes('SHOW COLUMNS')) return [[{ Field: 'dte_status' }]];
      queryOrder.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('SELECT id, isLocked')) {
        return [[{ id: 'dc-order', isLocked: 1, dte_status: 'UNBILLED', dte_sello_recepcion: null }]];
      }
      if (sql.includes("SET dte_status = 'EMITTING'")) {
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT * FROM daily_cuts WHERE id = ?')) {
        // Simular fallo controlado antes de transmitir para verificar orden y reversión
        const boom = new Error('Simulated pre-transmit error');
        boom.statusCode = 503;
        throw boom;
      }
      if (sql.includes('SET dte_status = ?')) {
        return [{ affectedRows: 1 }];
      }
      return [[]];
    };
    await assert.rejects(
      () => emitCutToSipe({ cutId: 'dc-order', cutType: 'daily', user: { id: 1, username: 'admin', role: 'admin' } }),
      (err) => err.statusCode === 503
    );
    const lockIdx = queryOrder.findIndex((q) => q.sql.includes("SET dte_status = 'EMITTING'") && q.sql.includes('isLocked = 1'));
    const selectAllIdx = queryOrder.findIndex((q) => q.sql.includes('SELECT * FROM daily_cuts WHERE id = ?'));
    const revertIdx = queryOrder.findIndex((q) => q.sql.includes('SET dte_status = ?') && q.params?.[0] === 'UNBILLED');
    assert.ok(lockIdx >= 0, 'Debe ejecutar UPDATE atómico a EMITTING con isLocked = 1');
    assert.ok(selectAllIdx > lockIdx, 'SELECT * definitivo debe ocurrir DESPUÉS de adquirir el lock EMITTING');
    assert.ok(revertIdx > selectAllIdx, 'Debe revertir EMITTING -> UNBILLED al fallar antes de transmitir');

    // 2d. Validaciones de NIT/NRC, totalPagar > 0 y congruencia suma de ítems vs subtotalGravado
    const invalidRes = validateCutDtePayload({
      tipoDte: '03',
      condicionOperacion: 2,
      customer: { nit: 'INVALID-NIT', nrc: 'X' },
      items: [{
        tipoItem: 2,
        cantidad: 1,
        uniMedida: 99,
        descripcion: 'Almacenaje',
        precioUnitario: 10,
        ventaGravada: 10,
        tributos: ['20']
      }],
      subtotalGravado: 15.00,
      totalPagar: 0
    });
    assert.equal(invalidRes.valid, false);
    assert.ok(invalidRes.errors.some((e) => /NIT/i.test(e)));
    assert.ok(invalidRes.errors.some((e) => /NRC/i.test(e)));
    assert.ok(invalidRes.errors.some((e) => /subtotalGravado/i.test(e)));
    assert.ok(invalidRes.errors.some((e) => /totalPagar/i.test(e)));

    // 2e. buildCutDtePayload aplica resolveBackendDailyCutDates, hidrata ambiente/emisor de contractStatus y preserva UTC-midnight Date
    const built = buildCutDtePayload({
      cutType: 'daily_cut',
      cutData: {
        id: 'dc-hydrate',
        startDate: new Date('2026-10-30T00:00:00.000Z'),
        endDate: new Date('2026-10-30T00:00:00.000Z'),
        congeladosData: [
          { fecha: '2026-10-16', stockFinal: 1000, precio: 0.001, totalMonto: 1.0 },
          { fecha: '2026-10-28', stockFinal: 1000, precio: 0.001, totalMonto: 1.0 }
        ],
        preparadosData: [],
        servicesData: []
      },
      contractStatus: {
        issuer: {
          razonSocial: 'Inversiones Lil Test, S.A. de C.V.',
          nit: '0614-270114-103-3',
          nrc: '230360-6',
          ambiente: 'Pruebas (00)',
          codigoMh: 'S002',
          branchId: 2
        }
      }
    });
    assert.equal(built.periodStart, '2026-10-16');
    assert.equal(built.periodEnd, '2026-10-28');
    assert.equal(built.dtePreview.identificacion.ambiente, '00');
    assert.equal(built.dtePreview.emisor.codEstable, 'S002');
    assert.equal(built.branchId, 2);

    // 2f. reconcileCutEmission restablece a UNBILLED si SIPE no tiene venta (y backfill cuando sí existe)
    const prevSipeHost = process.env.SIPE_DB_HOST;
    const prevSipeName = process.env.SIPE_DB_NAME;
    const prevSipeUser = process.env.SIPE_DB_USER;
    const prevSipePass = process.env.SIPE_DB_PASS;
    const prevSipePort = process.env.SIPE_DB_PORT;
    delete process.env.SIPE_DB_HOST;
    delete process.env.SIPE_DB_NAME;
    delete process.env.SIPE_DB_USER;
    delete process.env.SIPE_DB_PASS;
    delete process.env.SIPE_DB_PORT;
    try {
      let updatedToUnbilled = false;
      pool.query = async (sql) => {
        if (sql.includes('SHOW COLUMNS')) return [[{ Field: 'dte_status' }]];
        if (sql.includes('SELECT * FROM daily_cuts WHERE id = ?')) {
          return [[{ id: 'dc-stuck-1', isLocked: 1, dte_status: 'EMITTING' }]];
        }
        if (sql.includes('FROM sales_payments') || sql.includes('FROM dtes')) {
          return [[]];
        }
        if (sql.includes("SET dte_status = 'UNBILLED'")) {
          updatedToUnbilled = true;
          return [{ affectedRows: 1 }];
        }
        return [[]];
      };
      const resetRes = await reconcileCutEmission('dc-stuck-1', 'daily', 'admin');
      assert.equal(resetRes.outcome, 'RESET_TO_UNBILLED');
      assert.equal(resetRes.dteStatus, 'UNBILLED');
      assert.equal(updatedToUnbilled, true);

      // Caso BACKFILLED cuando SIPE tiene la venta
      pool.query = async (sql) => {
        if (sql.includes('SHOW COLUMNS')) return [[{ Field: 'dte_status' }]];
        if (sql.includes('SELECT * FROM daily_cuts WHERE id = ?')) {
          return [[{ id: 'dc-stuck-2', isLocked: 1, dte_status: 'EMITTING' }]];
        }
        if (sql.includes('FROM sales_payments')) {
          return [[{
            sale_id: 777,
            dte_codigo: 'UUID-REAL-777',
            dte_control: 'DTE-03-S001P001-000000000000777',
            dte_sello: 'SELLO-MH-777',
            dte_status: 'PROCESADO',
            sh_created: '2026-10-28T15:00:00.000Z'
          }]];
        }
        return [{ affectedRows: 1 }];
      };
      const backfillRes = await reconcileCutEmission('dc-stuck-2', 'daily', 'admin');
      assert.equal(backfillRes.outcome, 'BACKFILLED');
      assert.equal(backfillRes.dteStatus, 'EMITTED');
      assert.equal(backfillRes.sipeSaleId, 777);
      assert.equal(backfillRes.dteNumeroControl, 'DTE-03-S001P001-000000000000777');
    } finally {
      if (prevSipeHost !== undefined) process.env.SIPE_DB_HOST = prevSipeHost;
      if (prevSipeName !== undefined) process.env.SIPE_DB_NAME = prevSipeName;
      if (prevSipeUser !== undefined) process.env.SIPE_DB_USER = prevSipeUser;
      if (prevSipePass !== undefined) process.env.SIPE_DB_PASS = prevSipePass;
      if (prevSipePort !== undefined) process.env.SIPE_DB_PORT = prevSipePort;
    }

    // 2g. Sin escritura duplicada de system_logs en sipeBillingService.js
    const sipeSrc = fs.readFileSync(path.join(ROOT, 'server/services/sipeBillingService.js'), 'utf8');
    assert.ok(!sipeSrc.includes('INSERT INTO system_logs'), 'sipeBillingService no debe duplicar INSERT INTO system_logs');
  });

  it('3. Cuts Routes: rechaza traslapes diarios (409 CUT_PERIOD_OVERLAP), duplicados de seguro (409 INSURANCE_CUT_DUPLICATE), DTE por sipe_sale_id y lock-status VERSION_CONFLICT', async () => {
    const router = express.Router();
    registerCutRoutes(router);

    const postDaily = findRouteHandlers(router, 'post', '/daily-cuts');
    const postIns = findRouteHandlers(router, 'post', '/insurance-cuts');
    const lockDaily = findRouteHandlers(router, 'put', '/daily-cuts/:id/lock-status');
    const delDaily = findRouteHandlers(router, 'delete', '/daily-cuts/:id');
    const adminUser = { id: 1, username: 'admin', role: 'admin' };

    // 3a. POST /daily-cuts rechaza traslape con 409 CUT_PERIOD_OVERLAP y adquiere GET_LOCK
    const seenLocks = [];
    pool.getConnection = async () => ({
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      async query(sql) {
        if (sql.includes('GET_LOCK')) {
          seenLocks.push(sql);
          return [[{ acquired: 1 }]];
        }
        if (sql.includes('RELEASE_LOCK')) {
          seenLocks.push(sql);
          return [[{ released: 1 }]];
        }
        if (sql.includes('WHERE NOT (endDate < ? OR startDate > ?)')) {
          return [[{ id: 'cut-existing', title: 'Corte 01/10 al 15/10', startDate: '2026-10-01', endDate: '2026-10-15' }]];
        }
        return [[]];
      }
    });
    const overlapRes = await invokeRoute(postDaily, {
      user: adminUser,
      body: { startDate: '2026-10-10', endDate: '2026-10-25' }
    });
    assert.equal(overlapRes.statusCode, 409);
    assert.equal(overlapRes.body.code, 'CUT_PERIOD_OVERLAP');
    assert.ok(seenLocks.some((s) => s.includes("GET_LOCK('inventario_daily_cuts_lock', 5)")));
    assert.ok(seenLocks.some((s) => s.includes("RELEASE_LOCK('inventario_daily_cuts_lock')")));

    // 3b. POST /insurance-cuts rechaza fecha de corte duplicada con 409 INSURANCE_CUT_DUPLICATE
    const insLocks = [];
    pool.getConnection = async () => ({
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      async query(sql) {
        if (sql.includes('GET_LOCK')) {
          insLocks.push(sql);
          return [[{ acquired: 1 }]];
        }
        if (sql.includes('RELEASE_LOCK')) {
          insLocks.push(sql);
          return [[{ released: 1 }]];
        }
        if (sql.includes('WHERE cutoffDate = ? AND id != ?')) {
          return [[{ id: 'ins-dup', title: 'Seguro Octubre', cutoffDate: '2026-10-31' }]];
        }
        return [[]];
      }
    });
    const dupInsRes = await invokeRoute(postIns, {
      user: adminUser,
      body: { cutoffDate: '2026-10-31', premiumRate: 0.1 }
    });
    assert.equal(dupInsRes.statusCode, 409);
    assert.equal(dupInsRes.body.code, 'INSURANCE_CUT_DUPLICATE');
    assert.ok(insLocks.some((s) => s.includes("GET_LOCK('inventario_insurance_cuts_lock', 5)")));

    // 3c. lock-status detecta DTE inmutable por sipe_sale_id aunque dte_status sea UNBILLED, y valida VERSION_CONFLICT
    pool.query = async (sql) => {
      if (sql.includes('FROM daily_cuts WHERE id = ?')) {
        return [[{
          id: 'dc-sale-link',
          title: 'Corte Con Venta SIPE',
          isLocked: 1,
          sipe_sale_id: 405,
          dte_codigo_generacion: null,
          dte_numero_control: null,
          dte_status: 'UNBILLED',
          updated_at: '2026-10-28T18:00:00.000Z'
        }]];
      }
      return [{ affectedRows: 1 }];
    };
    const unlockWithSale = await invokeRoute(lockDaily, {
      method: 'PUT',
      params: { id: 'dc-sale-link' },
      body: { isLocked: false },
      user: adminUser
    });
    assert.equal(unlockWithSale.statusCode, 409);

    const lockVersionConflict = await invokeRoute(lockDaily, {
      method: 'PUT',
      params: { id: 'dc-sale-link' },
      headers: { 'x-base-version': JSON.stringify({ updatedAt: '2026-10-28T12:00:00.000Z' }) },
      body: { isLocked: true },
      user: adminUser
    });
    assert.equal(lockVersionConflict.statusCode, 409);
    assert.equal(lockVersionConflict.body.code, 'VERSION_CONFLICT');

    // 3d. DELETE /daily-cuts/:id ejecuta DELETE + sync_tombstones en una misma transacción
    const txQueries = [];
    let txCommitted = false;
    pool.getConnection = async () => ({
      async beginTransaction() {},
      async commit() { txCommitted = true; },
      async rollback() {},
      release() {},
      async query(sql) {
        txQueries.push(sql);
        if (sql.includes('SELECT id, title')) {
          return [[{ id: 'dc-del', title: 'Corte Borrable', isLocked: 0, sipe_sale_id: null, dte_codigo_generacion: null, dte_numero_control: null, dte_status: 'UNBILLED' }]];
        }
        return [{ affectedRows: 1 }];
      }
    });
    const delRes = await invokeRoute(delDaily, {
      method: 'DELETE',
      params: { id: 'dc-del' },
      user: adminUser
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(txCommitted, true);
    assert.ok(txQueries.some((s) => s.includes('DELETE FROM daily_cuts')));
    assert.ok(txQueries.some((s) => s.includes('INSERT INTO sync_tombstones')));
  });

  it('4. Matemática canónica round2, formatTimestampLocal UTC naive y guardia lbs en resolveServiceDetails', () => {
    // 4a. round2 canónico
    assert.equal(round2(1.005), 1.01);
    assert.equal(round2(0.145), 0.15);
    assert.equal(round2(-0.001), 0);
    assert.equal(round2(NaN), 0);

    // 4b. Congruencia sin contradicción "$10.03 + $1.30 = $11.34"
    const congTot = calculateStorageTotals([{ stockFinal: 10004, totalMonto: 10.004 }]);
    const prepTot = calculateStorageTotals([{ stockFinal: 1, totalMonto: 0.034 }]);
    assert.equal(congTot.totalMonto, 10.00);
    assert.equal(prepTot.totalMonto, 0.03);
    const fin = calculateSummary2Financials({
      congMonto: congTot.totalMonto,
      prepMonto: prepTot.totalMonto,
      servMonto: 0,
      ivaRate: 0.13
    });
    assert.equal(fin.subtotal, 10.03);
    assert.equal(fin.iva, 1.30);
    assert.equal(fin.totalGeneral, 11.33);

    // 4c. formatTimestampLocal trata strings SQL naive como UTC igual que ISO con Z
    assert.equal(
      formatTimestampLocal('2026-05-01 03:30:00'),
      formatTimestampLocal('2026-05-01T03:30:00.000Z')
    );
    assert.equal(formatTimestampLocal('2026-05-01'), '01/05/2026');

    // 4d. resolveServiceDetails restringe inferencia de lbs a /^temperatura/i y qty <= 1
    const operService = resolveServiceDetails({
      description: 'Descarga Rastra 20,000 lbs en muelle',
      quantity: 2,
      unitPrice: 54,
      value: 108
    });
    assert.equal(operService.quantity, 2, 'Servicio operativo no debe cambiar cantidad a 20000');
    assert.equal(operService.unitPrice, 54);
    assert.equal(operService.value, 108);

    const tempAlreadyQty = resolveServiceDetails({
      description: 'Temperatura Promedio -10°C (1,425 lbs)',
      quantity: 1500,
      unitPrice: 0.006,
      value: 9.0
    });
    assert.equal(tempAlreadyQty.quantity, 1500, 'Temperatura con qty > 1 no debe sobrescribirse por el texto');

    const legacyTemp = resolveServiceDetails({
      description: 'Temperatura Promedio -10°C (1,425 lbs)',
      quantity: 1,
      unitPrice: 8.55,
      value: 8.55
    });
    assert.equal(legacyTemp.quantity, 1425, 'Temperatura legada con qty=1 debe extraer 1425 lbs');
    assert.equal(legacyTemp.unitPrice, 0.006);
  });

  it('5. Exportadores: exportMovimientos sin duplicar servicios, exportCorteSeguro con unitRate/3-dec/totalUnits/fallback, exportCuadroCliente y exportResumenCompleto', async () => {
    // 5a. exportMovimientos: movimiento con 3 ítems y 1 servicio -> servicio aparece SOLO 1 vez (idx === 0)
    const movCsvFile = await exportMovimientos({
      products: [
        { id: 'p1', sku: 'S1', description: 'Prod 1' },
        { id: 'p2', sku: 'S2', description: 'Prod 2' },
        { id: 'p3', sku: 'S3', description: 'Prod 3' }
      ],
      movements: [{
        date: '2026-10-20',
        type: 'in',
        refType: 'Factura',
        refNumber: '1001',
        items: [
          { productId: 'p1', qtyUnits: 10, qtyPounds: 100, qtyBaskets: 0 },
          { productId: 'p2', qtyUnits: 5, qtyPounds: 50, qtyBaskets: 0 },
          { productId: 'p3', qtyUnits: 2, qtyPounds: 20, qtyBaskets: 0 }
        ],
        services: [{ description: 'Descarga Rastra', value: 54 }]
      }],
      format: 'csv',
      returnFile: true
    });
    const movCsvText = decodeBase64Utf8(movCsvFile.contentBase64);
    const serviceMatches = movCsvText.match(/Descarga Rastra \(\$54\.00\)/g) || [];
    assert.equal(serviceMatches.length, 1, 'El servicio debe emitirse únicamente en el primer ítem (idx === 0)');

    // 5b. exportCorteSeguro (CSV y XLSX): unitRate cuando valuationMetric==='units', 3 decimales, totalUnits en footer y totals fallback
    const insRows = [
      {
        code: 'U-01',
        material: 'Caja Maestra',
        units: 25,
        pounds: 0,
        baskets: 0,
        valuationMetric: 'units',
        unitRate: 12.345,
        poundRate: null,
        basketRate: null,
        insuredValue: 308.63,
        premium: 0.3086
      },
      {
        code: 'L-01',
        material: 'Pechuga Cruda',
        units: 10,
        pounds: 500,
        baskets: 0,
        valuationMetric: 'pounds',
        unitRate: null,
        poundRate: 1.255,
        basketRate: null,
        insuredValue: 627.50,
        premium: 0.6275
      }
    ];
    const segCsvFile = await exportCorteSeguro({
      cutoffDate: '2026-10-31',
      premiumRate: 0.1,
      reportRows: insRows,
      // Omitimos totals a propósito para validar el fallback automático
      format: 'csv',
      returnFile: true
    });
    const segCsvText = decodeBase64Utf8(segCsvFile.contentBase64);
    assert.match(segCsvText, /U-01,Caja Maestra,25,0,0,12\.345,,308\.63/);
    assert.match(segCsvText, /,TOTAL GENERAL,35,500,0,,,936\.13,0\.94/);

    const segXlsxFile = await exportCorteSeguro({
      cutoffDate: '2026-10-31',
      premiumRate: 0.1,
      reportRows: insRows,
      format: 'xlsx',
      returnFile: true
    });
    const XLSX = await getXLSX();
    const wb = XLSX.read(Buffer.from(segXlsxFile.contentBase64, 'base64'), {
      type: 'buffer',
      cellNF: true,
      cellStyles: true
    });
    const ws = wb.Sheets.Corte_Seguro;
    const rateCell = Object.values(ws).find((c) => c && c.t === 'n' && Math.abs(c.v - 12.345) < 1e-6);
    assert.ok(rateCell, 'Debe existir celda numérica con unitRate 12.345 en XLSX');
    assert.equal(rateCell.z, '"$"#,##0.000', 'Tarifa unitaria debe formatearse con 3 decimales');

    // 5c. exportCuadroClienteCuartoFrio y buildSummary2WordHtml respetan showCongelados=false, tarifa congelada y quantity=0
    const cuadroCsv = await exportCuadroClienteCuartoFrio({
      startDate: '2026-10-01',
      endDate: '2026-10-01',
      congeladosRows: [],
      preparadosRows: [{ fecha: '2026-10-01', stockInicial: 10, entradas: 0, salidas: 0, stockFinal: 10, precio: 0.045, totalMonto: 0.45 }],
      showCongelados: false,
      showPreparados: true,
      extraServices: [{ date: '2026-10-01', description: 'Cortesía', quantity: 0, unitPrice: 0, value: 0, _manualEdit: true }],
      format: 'csv',
      returnFile: true
    });
    const cuadroText = decodeBase64Utf8(cuadroCsv.contentBase64);
    assert.ok(!cuadroText.includes('ENTRADA LB'), 'No debe imprimir tabla Congelados cuando showCongelados=false');
    assert.match(cuadroText, /\$0\.045\/cesta/, 'Debe usar la tarifa de la fila congelada (0.045)');

    const wordHtml = buildSummary2WordHtml({
      startDate: '2026-10-01',
      endDate: '2026-10-01',
      showCongelados: false,
      showPreparados: true,
      congeladosRows: [],
      preparadosRows: [{ fecha: '2026-10-01', descripcion: 'Prep', stockInicial: 10, entradas: 0, salidas: 0, stockFinal: 10, precio: 0.045, totalMonto: 0.45 }],
      prepTotals: { invInicial: 10, entradas: 0, salidas: 0, stockFinal: 10, totalMonto: 0.45 },
      servicesData: [{ date: '2026-10-01', description: 'Cortesía', quantity: 0, unitPrice: 0, value: 0 }]
    });
    assert.match(wordHtml, /Tarifa: \$0\.045 \/ cesta \/ día/);
    assert.match(wordHtml, /<td>0<\/td>/, 'Debe conservar quantity = 0 en lugar de convertirlo a 1');

    // 5d. exportResumenCompleto conserva subtotales por categoría y no suma unidades mixtas en el gran total
    const resCsv = await exportResumenCompleto({
      startDate: '2026-10-01',
      endDate: '2026-10-05',
      summaryData: [
        { producto: 'P1', categoria: 'Congelados', unidad: 'Lbs', stockInicial: 10, entradas: 5, salidas: 0, stockFinal: 15, precio: 2, total: 30 },
        { producto: 'P2', categoria: 'Preparados', unidad: 'Cst', stockInicial: 2, entradas: 1, salidas: 0, stockFinal: 3, precio: 10, total: 30 }
      ],
      format: 'csv',
      returnFile: true
    });
    const resText = decodeBase64Utf8(resCsv.contentBase64);
    assert.match(resText, /Subtotal Congelados,Congelados,Lbs,10,5,0,15,,30\.00/);
    assert.match(resText, /Subtotal Preparados,Preparados,Cst,2,1,0,3,,30\.00/);
    assert.match(resText, /TOTAL VALORACION INVENTARIO,,,,,,,,60\.00/);
  });

  it('6. Contratos Frontend & Script: SipeBillingModal, Summary2, InsuranceReport, Summary, InventoryCount y script de temperatura', () => {
    const modalSrc = fs.readFileSync(path.join(ROOT, 'src/components/Billing/SipeBillingModal.jsx'), 'utf8');
    const summary2Src = fs.readFileSync(path.join(ROOT, 'src/components/Summary/Summary2.jsx'), 'utf8');
    const insSrc = fs.readFileSync(path.join(ROOT, 'src/components/Insurance/InsuranceReport.jsx'), 'utf8');
    const summarySrc = fs.readFileSync(path.join(ROOT, 'src/components/Summary/Summary.jsx'), 'utf8');
    const invCountSrc = fs.readFileSync(path.join(ROOT, 'src/components/Inventory/InventoryCount.jsx'), 'utf8');
    const recalcSrc = fs.readFileSync(path.join(ROOT, 'scripts/recalculate-historical-temperature-services.js'), 'utf8');

    // SipeBillingModal contrato estricto
    assert.match(modalSrc, /detailMode === 'unitary' \? 'itemized' : 'grouped'/);
    assert.ok(!modalSrc.includes("'detailed'"), 'No debe enviar servicesMode="detailed"');
    assert.ok(!modalSrc.includes('sipe_draft_or_staging'), 'No debe usar emissionMode="sipe_draft_or_staging"');
    assert.match(modalSrc, /value="sipe_draft"/);
    assert.ok(!modalSrc.includes('DTE-03-S001P001-000000000000001'), 'No debe mostrar número de control falso');
    assert.match(modalSrc, /\/api\/billing\/reconcile\//);
    assert.match(modalSrc, /Emisión en curso o interrumpida/);
    assert.match(modalSrc, /new AbortController\(\)/);

    // Summary2 & InsuranceReport & Summary guards
    assert.match(summary2Src, /AUTO_DAILY_CUT_TITLE_RE/);
    assert.match(summary2Src, /cutIsLocked\s*\?\s*\(Array\.isArray/);
    assert.match(summary2Src, /!isBilled && \(!isLocked \|\| saveStatus === 'saving'\)/);
    assert.match(summary2Src, /canSendEmail && \(/);
    assert.match(insSrc, /!isBilled && \(!isLocked \|\| saveStatus === 'saving'\)/);
    assert.match(insSrc, /canSendEmail && \(/);
    assert.match(summarySrc, /canSendEmail && \(/);
    assert.match(summarySrc, /currentY > 240/);
    assert.match(invCountSrc, /date:\s*effectiveDate/);

    // Recalculate historical temperature script hardening
    assert.match(recalcSrc, /dateStrings:\s*\['DATE'\]/);
    assert.match(recalcSrc, /timezone:\s*'Z'/);
    assert.match(recalcSrc, /applyDynamicContractRates/);
    assert.match(recalcSrc, /movData\.type !== 'in'/);
    assert.match(recalcSrc, /FROM daily_cuts/);
    assert.match(recalcSrc, /\/\^temperatura\/i/);
  });
});
