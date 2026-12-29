/**
 * Utilidades RBAC compartidas en Frontend (congruentes con server/middleware/auth.js).
 */

export const SENSITIVE_SECURITY_SUBMODULES = new Set([
  'security-users',
  'security-roles',
  'security-access'
]);

/**
 * Verificación estricta de administrador alineada con `req.user.role === 'admin'` en el backend.
 */
export const isStrictAdmin = (user) =>
  Boolean(user && String(user.role || '').trim().toLowerCase() === 'admin');

/**
 * Resuelve si una matriz de permisos concede una acción sobre un módulo.
 * Replica la lógica exacta de `hasModulePermission` en `server/middleware/auth.js`:
 *  - Si se pasa `user` y es administrador estricto, concede acceso inmediato.
 *  - Equivalencia operativa en `inventory-count` (`create` y `edit`).
 *  - Denegación explícita (`false`) prevalece sobre cualquier fallback.
 *  - Fallback legacy `security` hacia `security-users` / `security-roles` / `security-access`
 *    solo aplica si NO existen claves granulares `security-*` (salvo `security.all === true`).
 *  - Fallback `summary2` -> `summary`.
 */
export const resolveModulePermission = (perms, moduleKey, action = 'view', user = null) => {
  if (user && isStrictAdmin(user)) return true;
  if (!perms || typeof perms !== 'object' || !moduleKey) return false;

  const mod = perms[moduleKey];

  if (typeof mod === 'boolean') {
    return mod;
  }

  // 1. Equivalencia operativa en toma física de inventario ('create' y 'edit' permiten registrar conteo)
  if (moduleKey === 'inventory-count' && (action === 'create' || action === 'edit')) {
    if (mod && (mod.create === true || mod.edit === true || mod.all === true)) {
      return true;
    }
  }

  // 2. Respetar siempre denegaciones explícitas en el módulo solicitado (sin caer a fallbacks)
  if (mod && mod[action] === false) {
    return false;
  }

  // 3. Verificación directa en el módulo solicitado
  if (mod && (mod[action] === true || mod.all === true)) {
    return true;
  }

  // 4. Fallback para submódulos de seguridad (ej. 'security-logs' hereda de 'security')
  // No heredar 'security.view' hacia 'security-users'/'security-roles'/'security-access' cuando
  // la matriz ya define submódulos granulares de seguridad (ej. rol Auditor), salvo 'security.all'.
  if (String(moduleKey).startsWith('security-')) {
    const baseSecurity = perms.security;
    if (baseSecurity !== undefined && baseSecurity !== null) {
      if (typeof baseSecurity === 'boolean') {
        const hasGranularSecurityKeys = Object.keys(perms).some((k) => k.startsWith('security-'));
        if (SENSITIVE_SECURITY_SUBMODULES.has(moduleKey) && hasGranularSecurityKeys) {
          return false;
        }
        return baseSecurity;
      }
      if (typeof baseSecurity === 'object') {
        if (baseSecurity.all === true) {
          return true;
        }
        if (SENSITIVE_SECURITY_SUBMODULES.has(moduleKey)) {
          const hasGranularSecurityKeys = Object.keys(perms).some((k) => k.startsWith('security-'));
          if (!hasGranularSecurityKeys && action === 'view' && baseSecurity.view === true) {
            return true;
          }
        } else if (baseSecurity[action] === true) {
          return true;
        }
      }
    }
  }

  // 5. Fallback de cortes: 'summary2' puede heredar de 'summary' si no tiene denegación explícita
  if (moduleKey === 'summary2') {
    const baseSummary = perms.summary;
    if (typeof baseSummary === 'boolean') {
      return baseSummary;
    }
    if (
      baseSummary &&
      typeof baseSummary === 'object' &&
      (baseSummary[action] === true || baseSummary.all === true)
    ) {
      return true;
    }
  }

  return false;
};

/**
 * Obtiene el objeto de permiso efectivo inicial para poblar la matriz UI (`RoleForm` / `UserAccess`).
 * Evita que la clave legacy `security` auto-marque y materialice al guardar permisos en
 * `security-users`, `security-roles`, `security-access` o `security-notifications` cuando
 * ya existen claves granulares `security-*` (salvo `security.all === true`).
 */
export const getEffectiveInitialModulePerm = (perms, moduleKey) => {
  if (!perms || typeof perms !== 'object' || !moduleKey) return null;

  const explicit = perms[moduleKey];
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit === 'boolean') {
      return {
        view: explicit,
        create: explicit,
        edit: explicit,
        delete: explicit,
        export: explicit
      };
    }
    if (typeof explicit === 'object') {
      return explicit;
    }
  }

  if (String(moduleKey).startsWith('security-')) {
    const baseSecurity = perms.security;
    if (!baseSecurity || typeof baseSecurity !== 'object') return null;

    if (baseSecurity.all === true) {
      return { view: true, create: true, edit: true, delete: true, export: true };
    }

    const hasGranularSecurityKeys = Object.keys(perms).some((k) => k.startsWith('security-'));
    if (hasGranularSecurityKeys) {
      return null;
    }

    if (SENSITIVE_SECURITY_SUBMODULES.has(moduleKey)) {
      return baseSecurity.view === true
        ? { view: true, create: false, edit: false, delete: false, export: false }
        : null;
    }

    return baseSecurity;
  }

  return null;
};
