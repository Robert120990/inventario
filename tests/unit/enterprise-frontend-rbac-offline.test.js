import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SENSITIVE_SECURITY_SUBMODULES,
  isStrictAdmin,
  resolveModulePermission,
  getEffectiveInitialModulePerm
} from '../../src/utils/rbacUtils.js';
import { SYSTEM_MODULES, GROUPS_ORDER } from '../../src/config/modules.js';
import {
  SENSITIVE_SNAPSHOT_KEYS,
  saveLocalSnapshot,
  loadLocalSnapshot,
  clearSensitiveOfflineSnapshots,
  setActiveOfflineUser,
  enqueueOfflineOperation,
  getOfflineQueue,
  saveOfflineQueue,
  clearOfflineQueue,
  retryOfflineOperation,
  setOnDemandConnectivity,
  getOnDemandStatus,
  syncOfflineQueueWithServer
} from '../../src/utils/onDemandOffline.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

describe('Enterprise Frontend Remediation: RBAC, Offline Engine, CSP & PWA', () => {
  let prevLocalStorage;
  let prevWindow;
  let store;

  beforeEach(() => {
    prevLocalStorage = globalThis.localStorage;
    prevWindow = globalThis.window;
    store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
      clear: () => { store.clear(); }
    };
    globalThis.window = {
      dispatchEvent: () => {},
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', db: 'connected' })
      })
    };
    setActiveOfflineUser(null, { reset: true });
    clearOfflineQueue();
    setOnDemandConnectivity({
      isOnline: true,
      isPageAccessible: true,
      dbConnected: true,
      isSyncing: false,
      waitingAuth: false,
      storageWarning: null,
      lastError: null
    });
  });

  afterEach(() => {
    setActiveOfflineUser(null, { reset: true });
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  it('1. rbacUtils: isStrictAdmin evalúa exclusivamente role === "admin" (sin falsos positivos)', () => {
    assert.equal(isStrictAdmin({ role: 'admin' }), true);
    assert.equal(isStrictAdmin({ role: ' ADMIN ' }), true);
    assert.equal(isStrictAdmin({ role: 'user', username: 'admin', role_id: 1, roleName: 'Administrador' }), false);
    assert.equal(isStrictAdmin({ role: 'administrador' }), false);
    assert.equal(isStrictAdmin(null), false);
    assert.equal(isStrictAdmin(undefined), false);
  });

  it('2. rbacUtils: Auditor con clave legacy security + submódulos granulares NO escala a security-users/roles/access/notifications', () => {
    const auditorPerms = {
      dashboard: { view: true },
      products: { view: true, create: false, edit: false, delete: false, export: true },
      summary: { view: true, export: true },
      summary2: { view: true, export: true },
      security: { view: true, create: false, edit: false, delete: false },
      'security-logs': { view: true, export: true },
      'security-sessions': { view: true, delete: false },
      'security-changelog': { view: true, create: false, delete: false },
      'security-manual': { view: true }
    };

    assert.equal(SENSITIVE_SECURITY_SUBMODULES.has('security-users'), true);
    assert.equal(SENSITIVE_SECURITY_SUBMODULES.has('security-roles'), true);
    assert.equal(SENSITIVE_SECURITY_SUBMODULES.has('security-access'), true);

    // Auditor NO debe ver submódulos sensibles de administración
    assert.equal(resolveModulePermission(auditorPerms, 'security-users', 'view'), false);
    assert.equal(resolveModulePermission(auditorPerms, 'security-roles', 'view'), false);
    assert.equal(resolveModulePermission(auditorPerms, 'security-access', 'view'), false);
    assert.equal(resolveModulePermission(auditorPerms, 'security-users', 'create'), false);

    // Auditor SÍ mantiene sus submódulos granulares explícitos
    assert.equal(resolveModulePermission(auditorPerms, 'security-logs', 'view'), true);
    assert.equal(resolveModulePermission(auditorPerms, 'security-logs', 'export'), true);
    assert.equal(resolveModulePermission(auditorPerms, 'security-sessions', 'view'), true);
    assert.equal(resolveModulePermission(auditorPerms, 'security-sessions', 'delete'), false);

    // En formularios UI (RoleForm / UserAccess), getEffectiveInitialModulePerm nunca auto-marca submódulos ausentes
    assert.equal(getEffectiveInitialModulePerm(auditorPerms, 'security-users'), null);
    assert.equal(getEffectiveInitialModulePerm(auditorPerms, 'security-roles'), null);
    assert.equal(getEffectiveInitialModulePerm(auditorPerms, 'security-access'), null);
    assert.equal(getEffectiveInitialModulePerm(auditorPerms, 'security-notifications'), null);
    assert.deepEqual(getEffectiveInitialModulePerm(auditorPerms, 'security-logs'), { view: true, export: true });

    // Matriz puramente legacy sin claves security-* solo permite view en submódulos sensibles; security.all permite todo
    const legacyViewOnly = { security: { view: true } };
    assert.equal(resolveModulePermission(legacyViewOnly, 'security-users', 'view'), true);
    assert.equal(resolveModulePermission(legacyViewOnly, 'security-users', 'edit'), false);
    assert.equal(resolveModulePermission({ security: { all: true }, 'security-logs': { view: true } }, 'security-roles', 'delete'), true);

    // Admin estricto siempre prevalece primero
    assert.equal(resolveModulePermission({ products: { delete: false } }, 'products', 'delete', { role: 'admin' }), true);

    // Equivalencia inventory-count create/edit y denegación explícita en summary2
    assert.equal(resolveModulePermission({ 'inventory-count': { view: true, create: false, edit: true } }, 'inventory-count', 'create'), true);
    assert.equal(resolveModulePermission({ summary: { view: true }, summary2: { view: false } }, 'summary2', 'view'), false);
    assert.equal(resolveModulePermission({ summary: { view: true, export: true } }, 'summary2', 'export'), true);
  });

  it('3. SYSTEM_MODULES: summary2 e insurance incluyen create y se eliminan acciones muertas', () => {
    const byId = new Map(SYSTEM_MODULES.map((m) => [m.id, m]));
    assert.equal(byId.size, SYSTEM_MODULES.length, 'Los IDs de SYSTEM_MODULES deben ser únicos');

    SYSTEM_MODULES.forEach((m) => {
      assert.ok(GROUPS_ORDER.includes(m.group), `Grupo inválido '${m.group}' en módulo '${m.id}'`);
      assert.ok(Array.isArray(m.actions) && m.actions.includes('view'), `Módulo '${m.id}' debe incluir acción 'view'`);
    });

    assert.ok(byId.get('summary2').actions.includes('create'));
    assert.ok(byId.get('insurance').actions.includes('create'));

    assert.equal(byId.get('inventory-count').actions.includes('delete'), false);
    assert.equal(byId.get('inventory-count').actions.includes('export'), false);
    assert.equal(byId.get('security-users').actions.includes('export'), false);
    assert.equal(byId.get('security-notifications').actions.includes('delete'), false);
  });

  it('4. onDemandOffline: syncOfflineQueueWithServer omite conflictos y respeta backoff nextRetryAt', async () => {
    setActiveOfflineUser({ id: 77, username: 'oper77' });

    const conflictOp = enqueueOfflineOperation({
      type: 'UPDATE_PRODUCT',
      module: 'products',
      label: 'Conflicto SKU-1',
      method: 'PUT',
      endpoint: '/api/products/p-1',
      body: { price: 11 },
      entityId: 'p-1'
    });
    const backoffOp = enqueueOfflineOperation({
      type: 'UPDATE_PRODUCT',
      module: 'products',
      label: 'Backoff SKU-2',
      method: 'PUT',
      endpoint: '/api/products/p-2',
      body: { price: 22 },
      entityId: 'p-2'
    });
    const readyOp = enqueueOfflineOperation({
      type: 'CREATE_PRODUCT',
      module: 'products',
      label: 'Listo SKU-3',
      method: 'POST',
      endpoint: '/api/products',
      body: { id: 'p-3', sku: 'SKU-3' },
      entityId: 'p-3'
    });

    const seeded = getOfflineQueue('77').map((item) => {
      if (item.id === conflictOp.id) {
        return { ...item, status: 'conflict', conflictCode: 'VERSION_CONFLICT', error: 'Conflicto previo' };
      }
      if (item.id === backoffOp.id) {
        return { ...item, status: 'pending', attempts: 2, nextRetryAt: Date.now() + 60_000 };
      }
      return item;
    });
    saveOfflineQueue(seeded, '77');

    const sentEndpoints = [];
    const res = await syncOfflineQueueWithServer({
      apiFetch: async (url) => {
        sentEndpoints.push(url);
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      },
      apiBaseUrl: '',
      currentUser: { id: 77, username: 'oper77' }
    });

    assert.deepEqual(sentEndpoints, ['/api/products'], 'Solo debe enviar la operación lista y omitir conflict + backoff');
    assert.equal(res.syncedCount, 1);
    assert.equal(res.failedCount, 0);
    assert.equal(res.remaining, 2);

    const remaining = getOfflineQueue('77');
    assert.equal(remaining.some((i) => i.id === conflictOp.id && i.status === 'conflict'), true);
    assert.equal(remaining.some((i) => i.id === backoffOp.id && i.nextRetryAt > Date.now()), true);
    assert.equal(remaining.some((i) => i.id === readyOp.id), false);

    // Reintento manual limpia nextRetryAt y permite envío inmediato
    const retriedBackoff = retryOfflineOperation(backoffOp.id, { userId: '77' });
    assert.equal(retriedBackoff.nextRetryAt, null);
  });

  it('5. onDemandOffline: SENSITIVE_SNAPSHOT_KEYS protege catálogo/tarifas y detecta fallo dual de almacenamiento', async () => {
    for (const key of ['products', 'contractRates', 'settings', 'categories', 'documentTypes', 'categoryUnits']) {
      assert.equal(SENSITIVE_SNAPSHOT_KEYS.has(key), true, `SENSITIVE_SNAPSHOT_KEYS debe incluir '${key}'`);
    }

    setActiveOfflineUser({ id: 88, username: 'oper88' });
    saveLocalSnapshot('products', [{ id: 'p-secret', sku: 'CONF-1' }]);
    saveLocalSnapshot('contractRates', { defaultStorageRatePounds: 0.099 });
    saveLocalSnapshot('settings', { name: 'Empresa Privada' });

    await clearSensitiveOfflineSnapshots();
    assert.deepEqual(loadLocalSnapshot('products', []), []);
    assert.deepEqual(loadLocalSnapshot('contractRates', null), null);
    assert.deepEqual(loadLocalSnapshot('settings', null), null);

    // Simular fallo simultáneo de localStorage + ausencia de IndexedDB -> storageWarning en _status
    globalThis.localStorage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    saveOfflineQueue([{ id: 'op-mem', method: 'POST', endpoint: '/api/products' }], '88');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.ok(
      getOnDemandStatus().storageWarning,
      'Debe activar storageWarning cuando fallan localStorage e IndexedDB'
    );
  });

  it('6. vercel.json CSP, public/sw.js normalización /index.html + catch fallback y guardias UI/A11y', () => {
    const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
    const globalRule = vercel.headers.find((h) => h.source === '/(.*)');
    assert.ok(globalRule, 'Debe existir regla global /(.*)');
    const headerMap = Object.fromEntries(globalRule.headers.map((h) => [h.key, h.value]));

    const csp = headerMap['Content-Security-Policy'] || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /connect-src 'self' https:\/\/api\.github\.com/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(headerMap['X-Content-Type-Options'], 'nosniff');
    assert.equal(headerMap['X-Frame-Options'], 'DENY');

    const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    assert.match(swSrc, /inventario-shell-v5-ondemand/);
    assert.match(swSrc, /cache\.put\('\/index\.html',\s*clone\)/);
    assert.match(swSrc, /\.catch\(\(\)\s*=>\s*cached\s*\|\|\s*new Response\('',\s*\{\s*status:\s*503\s*\}\)\)/);
    assert.match(swSrc, /version\.json/);
    assert.match(swSrc, /changelog\.json/);

    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const mainJsx = fs.readFileSync(path.join(ROOT, 'src/main.jsx'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(ROOT, 'src/index.css'), 'utf8');
    const loginSrc = fs.readFileSync(path.join(ROOT, 'src/components/Login/Login.jsx'), 'utf8');
    const sysLogSrc = fs.readFileSync(path.join(ROOT, 'src/components/Security/Audit/SystemLog.jsx'), 'utf8');

    assert.match(indexHtml, /<link rel="apple-touch-icon" href="\/pwa-icon-192\.png"\s*\/>/);
    assert.match(mainJsx, /<ErrorBoundary>[\s\S]*<App\s*\/>[\s\S]*<\/ErrorBoundary>/);
    assert.match(cssSrc, /:focus-visible/);
    assert.match(cssSrc, /\.email-list-pane[\s\S]*padding-bottom:\s*5rem/);
    assert.match(loginSrc, /htmlFor="login-password"/);
    assert.match(loginSrc, /autoComplete="current-password"/);
    assert.match(sysLogSrc, /CREATE_VERSION/);
    assert.match(sysLogSrc, /EMIT_SIPE_DTE/);
    assert.match(sysLogSrc, /value="security-users"/);
    assert.ok(!sysLogSrc.includes('REGISTER_VERSION'), 'SystemLog no debe conservar la acción muerta REGISTER_VERSION');
  });
});
