import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import pool from '../db.js';
import { safeJsonParse } from '../utils/helpers.js';

const DEFAULT_SECRET = 'inventario_secure_dev_jwt_secret_key_2026';

const INSECURE_SECRET_PATTERNS = ['defecto', 'tu_clave', 'secret', '123456', 'cambiame'];
let resolvedSecret = process.env.JWT_SECRET || DEFAULT_SECRET;
if (process.env.NODE_ENV === 'production') {
    const s = String(process.env.JWT_SECRET || '').trim();
    if (!s) {
        if (!process.env.DB_PASS) {
            throw new Error('CRITICAL: JWT_SECRET debe estar definido y tener al menos 32 caracteres en entorno de producción.');
        }
        console.warn('WARNING: JWT_SECRET no está definido en producción. Usando clave determinista derivada de entorno hasta configurar JWT_SECRET en Vercel.');
        resolvedSecret = crypto
            .createHmac('sha256', DEFAULT_SECRET)
            .update(`${process.env.DB_HOST || ''}:${process.env.DB_USER || ''}:${process.env.DB_PASS || ''}:${process.env.DB_NAME || ''}`)
            .digest('hex');
    } else if (s.length < 32 || INSECURE_SECRET_PATTERNS.some(p => s.toLowerCase().includes(p))) {
        console.warn('WARNING: JWT_SECRET debe tener al menos 32 caracteres y no contener palabras clave de plantilla en entorno de producción. Rota esta variable en Vercel.');
        resolvedSecret = s;
    } else {
        resolvedSecret = s;
    }
}

export const JWT_SECRET = resolvedSecret;

const AUTH_CACHE_TTL_MS = 20000; // 20s TTL
const AUTH_CACHE_MAX_ENTRIES = 500;
const authCache = new Map();

const isTestEnv =
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some(a => a.includes('.test.js'));

const isAuthCacheEnabled = () => !isTestEnv && !process.env.VERCEL;

export const invalidateAuthCache = (userId = null, sessionId = null) => {
    if (userId === null && sessionId === null) {
        authCache.clear();
        return;
    }
    const normalizedUserId =
        userId !== null && userId !== undefined && Number.isFinite(Number(userId))
            ? Number(userId)
            : userId;
    const uidPrefix = normalizedUserId !== null && normalizedUserId !== undefined ? `${normalizedUserId}:` : null;
    const sidSuffix = sessionId !== null ? `:${sessionId}` : null;
    for (const key of authCache.keys()) {
        const matchUser = uidPrefix === null || key.startsWith(uidPrefix);
        const matchSession = sidSuffix === null || key.endsWith(sidSuffix);
        if (matchUser && matchSession) {
            authCache.delete(key);
        }
    }
};

export const verifyToken = async (req, res, next) => {
    // Evitar doble consulta a la base de datos si el middleware global ya autenticó la petición
    if (req.user && req.user.id) {
        return next();
    }

    const authHeader = req.headers['authorization'];
    if (!authHeader || typeof authHeader !== 'string') {
        return res.status(401).json({ error: 'Un token de acceso es requerido para la autenticación.' });
    }

    if (!authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Formato de token inválido. Se requiere el esquema Bearer.' });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
        return res.status(401).json({ error: 'Formato de token inválido.' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    } catch {
        return res.status(401).json({ error: 'Token inválido o expirado.' });
    }

    const cacheKey = decoded?.sessionId ? `${decoded.id}:${decoded.sessionId}` : null;
    if (isAuthCacheEnabled() && cacheKey) {
        const cached = authCache.get(cacheKey);
        if (cached) {
            if (cached.expiresAt > Date.now()) {
                req.user = { ...cached.user };
                return next();
            }
            authCache.delete(cacheKey);
        }
    }

    try {
        // 1. Verificar si el usuario existe y está activo
        const [rows] = await pool.query(
            `SELECT u.id, u.username, u.email, u.role, u.role_id, u.isActive, u.permissions,
                    r.name as roleName, r.permissions as rolePermissions
             FROM users u
             LEFT JOIN roles r ON u.role_id = r.id
             WHERE u.id = ?`,
            [decoded.id]
        );

        if (rows.length === 0) {
            return res.status(401).json({ error: 'Usuario no encontrado o dado de baja.' });
        }

        const user = rows[0];
        if (user.isActive === 0 || user.isActive === false) {
            return res.status(401).json({ error: 'Cuenta de usuario desactivada por el administrador.' });
        }

        // 2. Verificar que la sesión activa exista en base de datos
        if (decoded.sessionId) {
            const [sessions] = await pool.query(
                'SELECT id FROM active_sessions WHERE id = ? AND userId = ?',
                [decoded.sessionId, user.id]
            );
            if (sessions.length === 0) {
                return res.status(401).json({ error: 'Sesión revocada o finalizada. Por favor inicia sesión nuevamente.' });
            }
        } else {
            return res.status(401).json({ error: 'Token inválido o desactualizado (falta identificador de sesión).' });
        }

        // 3. Resolver matriz de permisos (prioridad: permisos personalizados del usuario -> permisos del rol)
        let permissions = user.permissions
            ? safeJsonParse(user.permissions, {})
            : (user.rolePermissions ? safeJsonParse(user.rolePermissions, {}) : {});
        if (!permissions || typeof permissions !== 'object') {
            permissions = {};
        }

        req.user = {
            id: user.id,
            username: user.username,
            email: user.email || null,
            role: user.role,
            role_id: user.role_id,
            roleName: user.roleName || (user.role === 'admin' ? 'Administrador' : 'Usuario'),
            permissions,
            sessionId: decoded.sessionId || null
        };

        if (isAuthCacheEnabled() && cacheKey) {
            if (authCache.size >= AUTH_CACHE_MAX_ENTRIES && !authCache.has(cacheKey)) {
                const oldestKey = authCache.keys().next().value;
                if (oldestKey !== undefined) {
                    authCache.delete(oldestKey);
                }
            }
            authCache.set(cacheKey, {
                user: { ...req.user },
                expiresAt: Date.now() + AUTH_CACHE_TTL_MS
            });
        }

        next();
    } catch (err) {
        const msg = process.env.NODE_ENV === 'production'
            ? 'Error interno al verificar autenticación.'
            : 'Error al verificar autenticación: ' + err.message;
        return res.status(500).json({ error: msg });
    }
};

export const generateToken = (userPayload) => {
    // Generamos el token con validez de 24 horas y algoritmo HS256 explícito
    return jwt.sign(userPayload, JWT_SECRET, { expiresIn: '24h', algorithm: 'HS256' });
};

export const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Acceso restringido únicamente a administradores.' });
    }
    next();
};

const SENSITIVE_SECURITY_SUBMODULES = new Set(['security-users', 'security-roles', 'security-access']);

export const hasModulePermission = (permissions, moduleName, action) => {
    if (!permissions || typeof permissions !== 'object') return false;

    const mod = permissions[moduleName];

    // 1. Equivalencia operativa en toma física de inventario ('create' y 'edit' permiten registrar conteo)
    if (moduleName === 'inventory-count' && (action === 'create' || action === 'edit')) {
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
    if (moduleName.startsWith('security-')) {
        const baseSecurity = permissions['security'];
        if (baseSecurity) {
            if (baseSecurity.all === true) {
                return true;
            }
            if (SENSITIVE_SECURITY_SUBMODULES.has(moduleName)) {
                const hasGranularSecurityKeys = Object.keys(permissions).some(k => k.startsWith('security-'));
                if (!hasGranularSecurityKeys && action === 'view' && baseSecurity.view === true) {
                    return true;
                }
            } else if (baseSecurity[action] === true) {
                return true;
            }
        }
    }

    // 5. Fallback de cortes: 'summary2' puede heredar de 'summary' si no tiene denegación explícita
    if (moduleName === 'summary2') {
        const baseSummary = permissions['summary'];
        if (baseSummary && (baseSummary[action] === true || baseSummary.all === true)) {
            return true;
        }
    }

    return false;
};

export const requirePermission = (moduleName, action = 'view') => {
    return async (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'No autenticado.' });
        }
        if (req.user.role === 'admin') {
            return next();
        }

        // Fast-path en memoria (0 consultas SQL extra cuando verifyToken ya pobló req.user.permissions)
        if (req.user.permissions !== undefined && req.user.permissions !== null && typeof req.user.permissions === 'object') {
            if (hasModulePermission(req.user.permissions, moduleName, action)) {
                return next();
            }
            return res.status(403).json({ 
                error: `Acceso denegado. No tienes permisos para realizar la acción '${action}' en el módulo '${moduleName}'.` 
            });
        }

        // Fallback a base de datos únicamente si req.user.permissions === undefined
        try {
            const [rows] = await pool.query(
                `SELECT u.permissions as userPerms, r.permissions as rolePerms
                 FROM users u
                 LEFT JOIN roles r ON u.role_id = r.id
                 WHERE u.id = ?`,
                [req.user.id]
            );

            if (rows.length === 0) {
                return res.status(403).json({ error: 'Usuario no encontrado o inactivo.' });
            }

            let permissions = {};
            if (rows[0].userPerms) {
                try { permissions = JSON.parse(rows[0].userPerms); } catch {}
            } else if (rows[0].rolePerms) {
                try { permissions = JSON.parse(rows[0].rolePerms); } catch {}
            }

            req.user.permissions = permissions || {};

            if (hasModulePermission(req.user.permissions, moduleName, action)) {
                return next();
            }

            return res.status(403).json({ 
                error: `Acceso denegado. No tienes permisos para realizar la acción '${action}' en el módulo '${moduleName}'.` 
            });
        } catch {
            return res.status(500).json({ error: 'Error al verificar permisos de usuario.' });
        }
    };
};
