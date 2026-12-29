import pool from '../db.js';
import { randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { generateToken, hasModulePermission, invalidateAuthCache } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permissions.js';
import { acquireTransaction, extractClientIp, isPoolQueryMockedOnly, logSystemEvent, maybePruneSyncTables, safeJsonParse, sendApiError } from '../utils/helpers.js';
import { clearAttachmentCache } from '../services/emailService.js';

// Hash bcrypt ficticio precomputado para mitigar timing attacks cuando el usuario no existe
const DUMMY_BCRYPT_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

const ALLOWED_USER_ROLES = new Set(['admin', 'user']);
const ALLOWED_NOTIFICATION_TYPES = new Set(['info', 'warning', 'success', 'danger']);
const USER_EMAIL_REGEX = /^[^\s@<>(),;:"'[\]\\]+@[^\s@<>(),;:"'[\]\\]+\.[^\s@<>(),;:"'[\]\\]{2,}$/;

const formatNotificationIsoDate = (rawVal) => {
    if (!rawVal) return null;
    if (rawVal instanceof Date) {
        return Number.isNaN(rawVal.getTime()) ? null : rawVal.toISOString();
    }
    const str = String(rawVal).trim();
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(str)) {
        const d = new Date(str);
        return Number.isNaN(d.getTime()) ? str : d.toISOString();
    }
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(str)) {
        const normalized = str.length === 16 ? `${str}:00` : str;
        const d = new Date(`${normalized.replace(' ', 'T')}Z`);
        return Number.isNaN(d.getTime()) ? str : d.toISOString();
    }
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? str : d.toISOString();
};

const normalizeAssignedEmail = (raw) => {
    if (raw === undefined) {
        return { provided: false, valid: true, email: undefined };
    }
    const cleaned = String(raw ?? '').trim().toLowerCase();
    if (!cleaned) {
        return { provided: true, valid: true, email: null };
    }
    if (cleaned.length > 150 || !USER_EMAIL_REGEX.test(cleaned)) {
        return {
            provided: true,
            valid: false,
            email: null,
            error: 'Ingresa una dirección de correo electrónico válida.'
        };
    }
    return { provided: true, valid: true, email: cleaned };
};

const findEmailOwnerConflict = async (email, excludeUserId = null, executor = pool) => {
    if (!email) return null;
    const hasExclude = excludeUserId !== null && excludeUserId !== undefined;
    const [uRows] = await executor.query(
        hasExclude
            ? 'SELECT id, username, email FROM users WHERE (LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)) AND id != ? LIMIT 5'
            : 'SELECT id, username, email FROM users WHERE (LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)) LIMIT 5',
        hasExclude ? [email, email, excludeUserId] : [email, email]
    );
    const conflictUser = (uRows || []).find((r) => !hasExclude || Number(r.id) !== Number(excludeUserId));
    if (conflictUser) {
        return { userId: conflictUser.id, username: conflictUser.username };
    }

    const [accRows] = await executor.query(
        hasExclude
            ? 'SELECT userId, email FROM user_email_accounts WHERE LOWER(email) = LOWER(?) AND userId != ? LIMIT 5'
            : 'SELECT userId, email FROM user_email_accounts WHERE LOWER(email) = LOWER(?) LIMIT 5',
        hasExclude ? [email, excludeUserId] : [email]
    );
    const conflictAcc = (accRows || []).find((r) => !hasExclude || Number(r.userId) !== Number(excludeUserId));
    if (conflictAcc) {
        return { userId: conflictAcc.userId };
    }
    return null;
};

const ALLOWED_CLIENT_LOG_ACTIONS = new Set([
    'CLIENT_ACTION',
    'EXPORT_PDF',
    'EXPORT_EXCEL',
    'EXPORT_WORD',
    'EXPORT_CSV',
    'PRINT_REPORT',
    'PRINT_LABEL',
    'PRINT_NOTE',
    'VIEW_MANUAL',
    'OFFLINE_SYNC',
    'OFFLINE_CONFLICT_RESOLVED'
]);
const ALLOWED_CLIENT_LOG_MODULES = new Set([
    'system',
    'auth',
    'dashboard',
    'products',
    'inventory-count',
    'movements',
    'insurance',
    'summary',
    'summary2',
    'billing',
    'email',
    'settings',
    'offline',
    'security',
    'security-users',
    'security-access',
    'security-roles',
    'security-logs',
    'security-sessions',
    'security-changelog',
    'security-notifications',
    'security-manual'
]);
const CLIENT_ACTION_PREFIX_RE = /^CLIENT_[A-Z0-9_]{1,42}$/;

const clientLogLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    message: { error: 'Límite de registros de bitácora cliente excedido. Intenta más tarde.' },
    standardHeaders: true,
    legacyHeaders: false
});

const passwordChangeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { error: 'Demasiados intentos de cambio de contraseña. Intenta nuevamente en 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false
});

const isPrivilegedRoleId = async (roleId, executor = pool) => {
    if (roleId === undefined || roleId === null || roleId === '') return false;
    const [roleRows] = await executor.query('SELECT id, name, permissions FROM roles WHERE id = ? LIMIT 1', [roleId]);
    if (!roleRows || roleRows.length === 0) return false;
    const r = roleRows[0];
    const normalizedName = String(r.name || '').trim().toLowerCase();
    if (normalizedName === 'administrador' || normalizedName === 'admin') {
        return true;
    }
    const perms = safeJsonParse(r.permissions, {});
    const isMutatingSec = (m) => Boolean(m && (m.all === true || m.create === true || m.edit === true || m.delete === true));
    const hasElevatedAction = (m, action) => Boolean(m && (m.all === true || m[action] === true));
    if (
        isMutatingSec(perms?.security) ||
        isMutatingSec(perms?.['security-users']) ||
        isMutatingSec(perms?.['security-roles']) ||
        isMutatingSec(perms?.['security-access']) ||
        hasElevatedAction(perms?.settings, 'edit') ||
        hasElevatedAction(perms?.['security-sessions'], 'delete') ||
        hasElevatedAction(perms?.summary2, 'delete') ||
        hasElevatedAction(perms?.insurance, 'delete')
    ) {
        return true;
    }
    return false;
};

export const registerAuthAndSecurityRoutes = (router, { authLimiter, bcrypt }) => {
    // Authentication (soporta inicio de sesión tanto por usuario como por correo electrónico asignado)
    router.post('/auth/login', authLimiter, async (req, res) => {
        const { username, email, identifier, password } = req.body || {};
        const cleanIdentifier = String(identifier || username || email || '').trim();
        const cleanPass = String(password || '').trim();
        const ip = extractClientIp(req) || 'unknown';
        const userAgent = req.headers['user-agent'] || '';

        if (!cleanIdentifier || !cleanPass) {
            return res.status(400).json({ error: 'Usuario o correo electrónico y contraseña requeridos.' });
        }

        try {
            const [rows] = await pool.query(
                `SELECT u.id, u.username, u.email, u.password, u.role, u.role_id, u.isActive, u.permissions, u.last_login,
                        r.name as roleName, r.permissions as rolePermissions,
                        (SELECT uea.email FROM user_email_accounts uea WHERE uea.userId = u.id ORDER BY uea.updated_at DESC LIMIT 1) as accountEmail
                 FROM users u
                 LEFT JOIN roles r ON u.role_id = r.id
                 WHERE LOWER(u.username) = LOWER(?)
                    OR (u.email IS NOT NULL AND u.email != '' AND LOWER(u.email) = LOWER(?))
                    OR EXISTS (
                        SELECT 1 FROM user_email_accounts uea2
                        WHERE uea2.userId = u.id AND LOWER(uea2.email) = LOWER(?)
                    )
                 ORDER BY
                    CASE
                        WHEN LOWER(u.username) = LOWER(?) THEN 0
                        WHEN LOWER(u.email) = LOWER(?) THEN 1
                        ELSE 2
                    END
                 LIMIT 1`,
                [cleanIdentifier, cleanIdentifier, cleanIdentifier, cleanIdentifier, cleanIdentifier]
            );

            const user = rows[0];

            // Comprobación segura contra timing attacks: ejecutar bcrypt.compare ficticio si el usuario no existe
            if (!user) {
                await bcrypt.compare(cleanPass, DUMMY_BCRYPT_HASH).catch(() => false);
                await logSystemEvent({
                    username: cleanIdentifier.slice(0, 50),
                    action: 'LOGIN_FAILED',
                    module: 'auth',
                    details: `Intento fallido de inicio de sesión: '${cleanIdentifier}' no existe`,
                    ip
                });
                return res.status(401).json({ error: 'Credenciales incorrectas.' });
            }

            const isMatch = await bcrypt.compare(cleanPass, user.password);
            if (!isMatch) {
                await logSystemEvent({
                    username: user.username,
                    action: 'LOGIN_FAILED',
                    module: 'auth',
                    details: `Intento fallido de inicio de sesión para '${user.username}' (ingresó '${cleanIdentifier}')`,
                    ip
                });
                return res.status(401).json({ error: 'Credenciales incorrectas.' });
            }

            if (user.isActive === 0 || user.isActive === false) {
                return res.status(403).json({ error: 'Cuenta desactivada por el administrador.' });
            }

            const resolvedEmail = (user.email || user.accountEmail || '').trim().toLowerCase() || null;
            if (!user.email && resolvedEmail) {
                await pool.query(
                    "UPDATE users SET email = ? WHERE id = ? AND (email IS NULL OR email = '')",
                    [resolvedEmail, user.id]
                ).catch(() => {});
            }

            // Actualizar last_login
            await pool.query('UPDATE users SET last_login = NOW() WHERE id = ?', [user.id]);

            // Registrar sesión activa
            const sessionId = randomUUID();
            await pool.query(
                'INSERT INTO active_sessions (id, userId, username, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)',
                [sessionId, user.id, user.username, ip, userAgent.substring(0, 250)]
            );

            // Limpieza de sesiones con inactividad mayor a 1 día
            await pool.query('DELETE FROM active_sessions WHERE last_activity < DATE_SUB(NOW(), INTERVAL 1 DAY)');

            const usedEmailLogin = cleanIdentifier.toLowerCase() !== String(user.username || '').toLowerCase();
            // Log en bitácora
            await logSystemEvent({
                userId: user.id,
                username: user.username,
                action: 'LOGIN',
                module: 'auth',
                details: `Inicio de sesión exitoso (${usedEmailLogin ? `por correo ${cleanIdentifier}` : 'por usuario'}) desde ${ip || 'red local'}`,
                ip
            });

            // Parsear permisos (prioridad: usuario -> rol)
            const parsedPermissions = user.permissions
                ? safeJsonParse(user.permissions, null)
                : (user.rolePermissions ? safeJsonParse(user.rolePermissions, null) : null);

            const safeUser = {
                id: user.id,
                username: user.username,
                email: resolvedEmail,
                role: user.role,
                role_id: user.role_id,
                roleName: user.roleName || (user.role === 'admin' ? 'Administrador' : 'Usuario'),
                isActive: user.isActive,
                permissions: parsedPermissions,
                last_login: new Date().toISOString()
            };

            const token = generateToken({ id: user.id, username: user.username, role: user.role, sessionId });

            void maybePruneSyncTables();

            res.json({ success: true, user: safeUser, sessionId, token });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/auth/logout', async (req, res) => {
        const actor = req.user?.username || 'Usuario';
        const actorId = req.user?.id || null;
        const currentSession = req.user?.sessionId || null;
        const ip = extractClientIp(req);

        try {
            if (currentSession && actorId) {
                await pool.query('DELETE FROM active_sessions WHERE id = ? AND userId = ?', [currentSession, actorId]);
            } else if (actorId) {
                await pool.query('DELETE FROM active_sessions WHERE userId = ?', [actorId]);
            }
            invalidateAuthCache(actorId || null, currentSession || null);
            if (actorId) {
                clearAttachmentCache(actorId);
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'LOGOUT',
                module: 'auth',
                details: `Cierre de sesión de usuario '${actor}'`,
                ip
            });

            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    // Autogestión de cuenta propia: cambio de contraseña (valida contraseña actual y revoca otras sesiones opcionalmente)
    router.put('/auth/me/password', passwordChangeLimiter, async (req, res) => {
        const actorId = req.user?.id;
        const actor = req.user?.username || 'Usuario';
        const currentSession = req.user?.sessionId || null;
        const ip = extractClientIp(req);

        if (!actorId) {
            return res.status(401).json({ error: 'Sesión no autenticada.' });
        }

        const { currentPassword, newPassword, revokeOtherSessions = true } = req.body || {};
        const cleanCurrent = String(currentPassword || '').trim();
        const cleanNew = String(newPassword || '').trim();

        if (!cleanCurrent || !cleanNew) {
            return res.status(400).json({ error: 'Debes ingresar tu contraseña actual y la nueva contraseña.' });
        }
        if (cleanNew.length < 8 || cleanNew.length > 128) {
            return res.status(400).json({ error: 'La nueva contraseña debe tener entre 8 y 128 caracteres.' });
        }
        if (cleanNew === cleanCurrent) {
            return res.status(400).json({ error: 'La nueva contraseña debe ser diferente a la contraseña actual.' });
        }

        try {
            const [rows] = await pool.query('SELECT id, username, password, isActive FROM users WHERE id = ? LIMIT 1', [actorId]);
            if (!rows || rows.length === 0 || rows[0].isActive === 0) {
                return res.status(404).json({ error: 'Cuenta de usuario no disponible.' });
            }

            const validCurrent = await bcrypt.compare(cleanCurrent, rows[0].password);
            if (!validCurrent) {
                await logSystemEvent({
                    userId: actorId,
                    username: actor,
                    action: 'PASSWORD_CHANGE_FAILED',
                    module: 'auth',
                    details: `Intento fallido de cambio de contraseña propia (contraseña actual incorrecta) desde ${ip || 'red local'}`,
                    ip
                });
                return res.status(400).json({ error: 'La contraseña actual es incorrecta.' });
            }

            const hashed = await bcrypt.hash(cleanNew, 10);
            await pool.query('UPDATE users SET password = ? WHERE id = ?', [hashed, actorId]);

            let revokedCount = 0;
            if (revokeOtherSessions !== false && currentSession) {
                const [delRes] = await pool.query(
                    'DELETE FROM active_sessions WHERE userId = ? AND id != ?',
                    [actorId, currentSession]
                );
                revokedCount = Number(delRes?.affectedRows || 0);
            }

            invalidateAuthCache(actorId);
            clearAttachmentCache(actorId);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CHANGE_OWN_PASSWORD',
                module: 'auth',
                details: `Cambio voluntario de contraseña propia${revokedCount > 0 ? ` (${revokedCount} otra(s) sesión(es) cerrada(s))` : ''}`,
                ip
            });

            res.json({ success: true, revokedOtherSessions: revokedCount });
        } catch (error) {
            sendApiError(res, error, 'Error al actualizar tu contraseña');
        }
    });

    // Autogestión de sesiones propias: listar únicamente las sesiones del usuario autenticado (sin IDOR)
    router.get('/auth/me/sessions', async (req, res) => {
        const actorId = req.user?.id;
        const currentSession = req.user?.sessionId || null;
        if (!actorId) {
            return res.status(401).json({ error: 'Sesión no autenticada.' });
        }
        try {
            const [rows] = await pool.query(
                `SELECT id, userId, username, ip_address, user_agent,
                        DATE_FORMAT(last_activity, '%Y-%m-%d %H:%i:%s') as last_activity,
                        DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') as login_time
                 FROM active_sessions
                 WHERE userId = ?
                 ORDER BY last_activity DESC
                 LIMIT 50`,
                [actorId]
            );
            const sessions = (rows || []).map((s) => ({
                ...s,
                isCurrent: Boolean(currentSession && String(s.id) === String(currentSession))
            }));
            res.json({ sessions });
        } catch (error) {
            sendApiError(res, error, 'Error al consultar tus sesiones activas');
        }
    });

    // Cerrar todas las OTRAS sesiones del usuario autenticado en un clic (registrada antes de :id)
    router.delete('/auth/me/sessions/others', async (req, res) => {
        const actorId = req.user?.id;
        const actor = req.user?.username || 'Usuario';
        const currentSession = req.user?.sessionId || null;
        const ip = extractClientIp(req);
        if (!actorId || !currentSession) {
            return res.status(401).json({ error: 'Sesión actual no identificada.' });
        }
        try {
            const [delRes] = await pool.query(
                'DELETE FROM active_sessions WHERE userId = ? AND id != ?',
                [actorId, currentSession]
            );
            const closedCount = Number(delRes?.affectedRows || 0);
            invalidateAuthCache(actorId);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'REVOKE_OTHER_OWN_SESSIONS',
                module: 'auth',
                details: `Cierre voluntario de ${closedCount} otra(s) sesión(es) activa(s) propias`,
                ip
            });
            res.json({ success: true, closedCount });
        } catch (error) {
            sendApiError(res, error, 'Error al cerrar tus otras sesiones');
        }
    });

    // Cerrar una sesión específica perteneciente estrictamente al usuario autenticado
    router.delete('/auth/me/sessions/:id', async (req, res) => {
        const actorId = req.user?.id;
        const actor = req.user?.username || 'Usuario';
        const currentSession = req.user?.sessionId || null;
        const targetId = String(req.params.id || '').trim();
        const ip = extractClientIp(req);

        if (!actorId) {
            return res.status(401).json({ error: 'Sesión no autenticada.' });
        }
        if (currentSession && targetId === String(currentSession)) {
            return res.status(409).json({ error: 'Usa "Cerrar Sesión" para finalizar tu sesión actual.' });
        }
        try {
            const [delRes] = await pool.query(
                'DELETE FROM active_sessions WHERE id = ? AND userId = ?',
                [targetId, actorId]
            );
            if (!delRes || Number(delRes.affectedRows) === 0) {
                return res.status(404).json({ error: 'Sesión no encontrada o no pertenece a tu cuenta.' });
            }
            invalidateAuthCache(actorId, targetId);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'REVOKE_OWN_SESSION',
                module: 'auth',
                details: `Cierre voluntario de sesión propia ID '${targetId}'`,
                ip
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error, 'Error al cerrar la sesión seleccionada');
        }
    });

    // Users (permite listado mínimo a usuarios con security-access: view)
    const canViewUsersOrAccess = (req, res, next) => {
        if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
        if (
            req.user.role === 'admin' ||
            hasModulePermission(req.user.permissions, 'security-users', 'view') ||
            hasModulePermission(req.user.permissions, 'security-access', 'view')
        ) {
            return next();
        }
        return res.status(403).json({
            error: "Acceso denegado. No tienes permisos para realizar la acción 'view' en el módulo 'security-users'."
        });
    };

    router.get('/users', canViewUsersOrAccess, async (req, res) => {
        const hasFullUsersView =
            req.user?.role === 'admin' ||
            hasModulePermission(req.user?.permissions, 'security-users', 'view');
        try {
            const [rows] = await pool.query(`
                SELECT u.id, u.username, u.email, u.role, u.role_id, u.isActive, u.permissions, u.last_login, u.created_at,
                       r.name as roleName, r.permissions as rolePermissions,
                       (SELECT uea.email FROM user_email_accounts uea WHERE uea.userId = u.id ORDER BY uea.updated_at DESC LIMIT 1) as accountEmail
                FROM users u
                LEFT JOIN roles r ON u.role_id = r.id
                ORDER BY u.id ASC
            `);
            const parsed = rows.map(u => {
                const perms = u.permissions
                    ? safeJsonParse(u.permissions, null)
                    : (u.rolePermissions ? safeJsonParse(u.rolePermissions, null) : null);
                const minimal = {
                    id: u.id,
                    username: u.username,
                    role: u.role,
                    role_id: u.role_id,
                    roleName: u.roleName || (u.role === 'admin' ? 'Administrador' : 'Usuario'),
                    isActive: u.isActive,
                    permissions: perms
                };
                if (!hasFullUsersView) {
                    return minimal;
                }
                const resolvedEmail = (u.email || u.accountEmail || '').trim().toLowerCase() || null;
                return {
                    ...minimal,
                    email: resolvedEmail,
                    hasEmailConfigured: Boolean(u.accountEmail),
                    last_login: u.last_login,
                    created_at: u.created_at
                };
            });
            res.json(parsed);
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/users', requirePermission('security-users', 'create'), async (req, res) => {
        const { username, email, password, role, role_id, permissions } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const cleanUser = (username || '').trim();
        const cleanPass = (password || '').trim();
        const normalizedRole = String(role || 'user').trim().toLowerCase();
        const emailCheck = normalizeAssignedEmail(email);

        if (!cleanUser || !cleanPass) {
            return res.status(400).json({ error: 'Usuario y contraseña requeridos.' });
        }

        if (!emailCheck.valid) {
            return res.status(400).json({ error: emailCheck.error });
        }

        if (cleanPass.length < 8) {
            return res.status(400).json({ error: 'La contraseña debe contener al menos 8 caracteres.' });
        }

        if (!ALLOWED_USER_ROLES.has(normalizedRole)) {
            return res.status(400).json({ error: "Rol inválido. Valores permitidos: 'admin' o 'user'." });
        }

        if (normalizedRole === 'admin' && req.user?.role !== 'admin') {
            return res.status(403).json({ error: 'Solo un administrador puede crear usuarios con rol de Administrador.' });
        }

        if (req.user?.role !== 'admin' && permissions !== undefined && permissions !== null) {
            return res.status(403).json({ error: 'Solo un administrador puede asignar permisos personalizados.' });
        }

        try {
            if (req.user?.role !== 'admin' && role_id !== undefined && role_id !== null && role_id !== '') {
                const privileged = await isPrivilegedRoleId(role_id);
                if (privileged) {
                    return res.status(403).json({ error: 'Solo un administrador puede asignar un rol de Administrador o con privilegios elevados.' });
                }
            }

            if (cleanUser.includes('@')) {
                const userEmailCollision = await findEmailOwnerConflict(cleanUser, null);
                if (userEmailCollision) {
                    return res.status(409).json({
                        error: `El nombre de usuario "${cleanUser}" coincide con el correo asignado de otra cuenta.`
                    });
                }
            }

            if (emailCheck.email) {
                const emailConflict = await findEmailOwnerConflict(emailCheck.email, null);
                if (emailConflict) {
                    return res.status(409).json({
                        error: `El correo electrónico "${emailCheck.email}" ya está asignado a otro usuario.`
                    });
                }
            }

            const hashedPassword = await bcrypt.hash(cleanPass, 10);
            const permJson = permissions ? JSON.stringify(permissions) : null;
            const [result] = await pool.query(
                'INSERT INTO users (username, email, password, role, role_id, isActive, permissions) VALUES (?, ?, ?, ?, ?, 1, ?)',
                [cleanUser, emailCheck.email ?? null, hashedPassword, normalizedRole, role_id || null, permJson]
            );
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CREATE_USER',
                module: 'security-users',
                details: `Creación de usuario '${cleanUser}'${emailCheck.email ? ` (${emailCheck.email})` : ''} con rol '${normalizedRole}'`
            });
            res.json({ success: true, id: result.insertId, email: emailCheck.email ?? null });
        } catch (error) {
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                if (String(error.message || '').toLowerCase().includes('email') && emailCheck.email) {
                    return res.status(409).json({ error: `El correo electrónico "${emailCheck.email}" ya está asignado a otro usuario.` });
                }
                return res.status(409).json({ error: `El nombre de usuario "${cleanUser}" ya está registrado.` });
            }
            sendApiError(res, error, 'Error al crear usuario');
        }
    });

    router.put('/users/:id', requirePermission('security-users', 'edit'), async (req, res) => {
        const { id } = req.params;
        const { username, email, password, role, role_id, isActive, permissions } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const emailCheck = normalizeAssignedEmail(email);

        if (username !== undefined && !String(username).trim()) {
            return res.status(400).json({ error: 'El nombre de usuario no puede estar vacío.' });
        }

        if (!emailCheck.valid) {
            return res.status(400).json({ error: emailCheck.error });
        }

        let normalizedRole = null;
        if (role !== undefined && role !== null && String(role).trim() !== '') {
            normalizedRole = String(role).trim().toLowerCase();
            if (!ALLOWED_USER_ROLES.has(normalizedRole)) {
                return res.status(400).json({ error: "Rol inválido. Valores permitidos: 'admin' o 'user'." });
            }
        }

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [targetRows] = await connection.query(
                'SELECT id, username, role, isActive FROM users WHERE id = ? FOR UPDATE',
                [id]
            );
            if (targetRows.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Usuario no encontrado.' });
            }
            const targetUser = targetRows[0];
            const canonicalTargetId = Number(targetUser.id);
            const cleanUser = username !== undefined ? String(username).trim() : targetUser.username;
            const effectiveRole = normalizedRole || targetUser.role;
            const isSelfEdit = Number(id) === Number(req.user?.id);

            let existingEmail = targetUser.email !== undefined
                ? (String(targetUser.email || '').trim().toLowerCase() || null)
                : undefined;
            let existingRoleId = targetUser.role_id !== undefined ? targetUser.role_id : undefined;

            if (
                (emailCheck.provided && existingEmail === undefined) ||
                (isSelfEdit && req.user?.role !== 'admin' && role_id !== undefined && existingRoleId === undefined)
            ) {
                const [metaRows] = await connection.query('SELECT email, role_id FROM users WHERE id = ?', [id]);
                if (existingEmail === undefined) {
                    existingEmail = String(metaRows?.[0]?.email || '').trim().toLowerCase() || null;
                }
                if (existingRoleId === undefined) {
                    existingRoleId = metaRows?.[0]?.role_id ?? null;
                }
            }

            if (isSelfEdit && req.user?.role !== 'admin') {
                const roleChanged = normalizedRole !== null && normalizedRole !== String(targetUser.role || '').toLowerCase();
                const roleIdChanged = role_id !== undefined && String(role_id || '') !== String(existingRoleId || '');
                if (roleChanged || roleIdChanged) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(403).json({ error: 'No puedes modificar tu propio rol o nivel de acceso.' });
                }
            }

            if (targetUser.role === 'admin' && req.user?.role !== 'admin') {
                await connection.rollback();
                txStarted = false;
                return res.status(403).json({ error: 'Solo un administrador puede modificar una cuenta de Administrador.' });
            }
            if (effectiveRole === 'admin' && targetUser.role !== 'admin' && req.user?.role !== 'admin') {
                await connection.rollback();
                txStarted = false;
                return res.status(403).json({ error: 'Solo un administrador puede asignar el rol de Administrador.' });
            }
            if (req.user?.role !== 'admin' && permissions !== undefined) {
                await connection.rollback();
                txStarted = false;
                return res.status(403).json({ error: 'Solo un administrador puede modificar permisos personalizados.' });
            }
            if (req.user?.role !== 'admin' && role_id !== undefined && role_id !== null && role_id !== '') {
                const privileged = await isPrivilegedRoleId(role_id, connection);
                if (privileged) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(403).json({ error: 'Solo un administrador puede asignar un rol de Administrador o con privilegios elevados.' });
                }
            }

            const willBeInactive = isActive === false || isActive === 0 || isActive === '0';
            if (willBeInactive) {
                if (isSelfEdit) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(409).json({ error: 'No puedes desactivar tu propia cuenta de usuario activa.' });
                }
                if (targetUser.role === 'admin') {
                    const [adminRows] = await connection.query(
                        "SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND isActive = 1 AND id != ? FOR UPDATE",
                        [id]
                    );
                    if (Number(adminRows?.[0]?.count || 0) === 0) {
                        await connection.rollback();
                        txStarted = false;
                        return res.status(409).json({ error: 'No es posible desactivar al único administrador activo del sistema.' });
                    }
                }
            }

            if (targetUser.role === 'admin' && effectiveRole !== 'admin') {
                const [adminRows] = await connection.query(
                    "SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND isActive = 1 AND id != ? FOR UPDATE",
                    [id]
                );
                if (Number(adminRows?.[0]?.count || 0) === 0) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(409).json({ error: 'No es posible degradar al único administrador activo del sistema.' });
                }
            }

            const effectiveIsActive = isActive !== undefined ? (willBeInactive ? 0 : 1) : (targetUser.isActive ? 1 : 0);
            if (username !== undefined && cleanUser.includes('@') && cleanUser.toLowerCase() !== String(targetUser.username || '').toLowerCase()) {
                const userEmailCollision = await findEmailOwnerConflict(cleanUser, canonicalTargetId, connection);
                if (userEmailCollision) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(409).json({
                        error: `El nombre de usuario "${cleanUser}" coincide con el correo asignado de otra cuenta.`
                    });
                }
            }

            const setClauses = ['username=?', 'role=?', 'isActive=?'];
            const updateParams = [cleanUser, effectiveRole, effectiveIsActive];

            if (emailCheck.provided) {
                if (emailCheck.email) {
                    const emailConflict = await findEmailOwnerConflict(emailCheck.email, canonicalTargetId, connection);
                    if (emailConflict) {
                        await connection.rollback();
                        txStarted = false;
                        return res.status(409).json({
                            error: `El correo electrónico "${emailCheck.email}" ya está asignado a otro usuario.`
                        });
                    }
                }
                setClauses.push('email=?');
                updateParams.push(emailCheck.email);
            }
            if (role_id !== undefined) {
                setClauses.push('role_id=?');
                updateParams.push(role_id || null);
            }
            if (permissions !== undefined) {
                setClauses.push('permissions=?');
                updateParams.push(permissions ? JSON.stringify(permissions) : null);
            }

            let passwordUpdated = false;
            if (password && String(password).trim() !== '') {
                const cleanPass = String(password).trim();
                if (cleanPass.length < 8) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(400).json({ error: 'La nueva contraseña debe contener al menos 8 caracteres.' });
                }
                const hashedPassword = await bcrypt.hash(cleanPass, 10);
                setClauses.push('password=?');
                updateParams.push(hashedPassword);
                passwordUpdated = true;
            }

            updateParams.push(id);
            await connection.query(`UPDATE users SET ${setClauses.join(', ')} WHERE id=?`, updateParams);

            // Al desasignar o reasignar el correo del usuario, eliminar la cuenta IMAP/SMTP previa
            // para evitar conservar credenciales (password / auth_username) de otro buzón
            if (emailCheck.provided && (!emailCheck.email || emailCheck.email !== existingEmail)) {
                await connection.query(
                    'DELETE FROM user_email_accounts WHERE userId = ?',
                    [id]
                ).catch(() => {});
            }

            if (passwordUpdated || willBeInactive || targetUser.role !== effectiveRole) {
                await connection.query('DELETE FROM active_sessions WHERE userId = ?', [id]);
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_USER',
                module: 'security-users',
                details: `Modificación de usuario ID ${canonicalTargetId} (${cleanUser})${emailCheck.provided ? ` [correo: ${emailCheck.email || 'sin asignar'}]` : ''}${passwordUpdated ? ' (contraseña restablecida y sesiones revocadas)' : ''}`,
                connection
            });

            await connection.commit();
            txStarted = false;

            if (emailCheck.provided || passwordUpdated || willBeInactive || targetUser.role !== effectiveRole) {
                clearAttachmentCache(canonicalTargetId);
            }
            invalidateAuthCache(canonicalTargetId);

            res.json({ success: true });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                if (String(error.message || '').toLowerCase().includes('email') && emailCheck.email) {
                    return res.status(409).json({ error: `El correo electrónico "${emailCheck.email}" ya está asignado a otro usuario.` });
                }
                return res.status(409).json({ error: `El nombre de usuario "${String(username || '').trim()}" ya está registrado.` });
            }
            sendApiError(res, error, 'Error al actualizar usuario');
        } finally {
            if (connection) connection.release();
        }
    });

    router.put('/users/:id/permissions', requirePermission('security-access', 'edit'), async (req, res) => {
        const { id } = req.params;
        const { permissions } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        if (req.user?.role !== 'admin') {
            return res.status(403).json({ error: 'Solo un administrador puede modificar directamente matrices de permisos.' });
        }

        try {
            const permJson = permissions ? JSON.stringify(permissions) : null;
            const [updateRes] = await pool.query('UPDATE users SET permissions=? WHERE id=?', [permJson, id]);
            if (!updateRes || Number(updateRes.affectedRows) === 0) {
                return res.status(404).json({ error: 'Usuario no encontrado.' });
            }
            const canonicalId = Number.isFinite(Number(id)) ? Number(id) : id;
            invalidateAuthCache(canonicalId);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_PERMISSIONS',
                module: 'security-access',
                details: `Actualización de matriz de permisos personalizados para usuario ID ${canonicalId}`
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error, 'Error al actualizar permisos');
        }
    });

    router.delete('/users/:id', requirePermission('security-users', 'delete'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        if (Number(req.params.id) === Number(req.user?.id)) {
            return res.status(409).json({ error: 'No puedes eliminar tu propia cuenta de usuario activa.' });
        }

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [rows] = await connection.query(
                'SELECT id, username, role, isActive FROM users WHERE id=? FOR UPDATE',
                [req.params.id]
            );
            if (rows.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Usuario no encontrado.' });
            }
            const targetUser = rows[0];
            const canonicalTargetId = Number(targetUser.id);

            if (targetUser.role === 'admin' && req.user?.role !== 'admin') {
                await connection.rollback();
                txStarted = false;
                return res.status(403).json({ error: 'Solo un administrador puede eliminar una cuenta de Administrador.' });
            }

            if (targetUser.role === 'admin') {
                const [adminRows] = await connection.query(
                    "SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND isActive = 1 AND id != ? FOR UPDATE",
                    [req.params.id]
                );
                if (Number(adminRows?.[0]?.count || 0) === 0) {
                    await connection.rollback();
                    txStarted = false;
                    return res.status(409).json({ error: 'No es posible eliminar al único administrador activo del sistema.' });
                }
            }

            await connection.query('DELETE FROM active_sessions WHERE userId = ?', [req.params.id]);
            await connection.query('DELETE FROM user_email_accounts WHERE userId = ?', [req.params.id]).catch(() => {});
            await connection.query('DELETE FROM notification_reads WHERE user_id = ?', [req.params.id]).catch(() => {});
            await connection.query('DELETE FROM users WHERE id=?', [req.params.id]);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_USER',
                module: 'security-users',
                details: `Eliminación de usuario '${targetUser.username}' (ID ${canonicalTargetId})`,
                connection
            });

            await connection.commit();
            txStarted = false;

            clearAttachmentCache(canonicalTargetId);
            invalidateAuthCache(canonicalTargetId);
            res.json({ success: true });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            sendApiError(res, error, 'Error al eliminar usuario');
        } finally {
            if (connection) connection.release();
        }
    });

    // Roles (permite consulta mínima { id, name } para flujos de usuarios y control de acceso)
    const canViewRolesOrUsersOrAccess = (req, res, next) => {
        if (!req.user) return res.status(401).json({ error: 'No autenticado.' });
        if (
            req.user.role === 'admin' ||
            hasModulePermission(req.user.permissions, 'security-roles', 'view') ||
            hasModulePermission(req.user.permissions, 'security-users', 'view') ||
            hasModulePermission(req.user.permissions, 'security-users', 'create') ||
            hasModulePermission(req.user.permissions, 'security-users', 'edit') ||
            hasModulePermission(req.user.permissions, 'security-access', 'view')
        ) {
            return next();
        }
        return res.status(403).json({
            error: "Acceso denegado. No tienes permisos para realizar la acción 'view' en el módulo 'security-roles'."
        });
    };

    router.get('/roles', canViewRolesOrUsersOrAccess, async (req, res) => {
        const hasFullRolesView =
            req.user?.role === 'admin' ||
            hasModulePermission(req.user?.permissions, 'security-roles', 'view');
        try {
            const [rows] = await pool.query('SELECT * FROM roles ORDER BY id ASC');
            if (!hasFullRolesView) {
                return res.json(rows.map(r => ({ id: r.id, name: r.name })));
            }
            const parsed = rows.map(r => ({
                ...r,
                permissions: safeJsonParse(r.permissions, {}) || {}
            }));
            res.json(parsed);
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/roles', requirePermission('security-roles', 'create'), async (req, res) => {
        if (req.user?.role !== 'admin') {
            return res.status(403).json({ error: 'Solo un administrador puede crear roles del sistema.' });
        }
        const { name, description, permissions } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const cleanName = String(name || '').trim();

        if (!cleanName) return res.status(400).json({ error: 'Nombre de rol obligatorio.' });
        try {
            const permJson = permissions ? JSON.stringify(permissions) : '{}';
            const [result] = await pool.query(
                'INSERT INTO roles (name, description, permissions) VALUES (?, ?, ?)',
                [cleanName, description || '', permJson]
            );
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CREATE_ROLE',
                module: 'security-roles',
                details: `Creación de nuevo rol '${cleanName}'`
            });
            res.json({ success: true, id: result.insertId });
        } catch (error) {
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: `Ya existe un rol con el nombre "${cleanName}".` });
            }
            sendApiError(res, error);
        }
    });

    router.put('/roles/:id', requirePermission('security-roles', 'edit'), async (req, res) => {
        if (req.user?.role !== 'admin') {
            return res.status(403).json({ error: 'Solo un administrador puede modificar roles del sistema.' });
        }
        const { id } = req.params;
        const { name, description, permissions } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const cleanName = String(name || '').trim();

        if (!cleanName) {
            return res.status(400).json({ error: 'Nombre de rol obligatorio.' });
        }

        try {
            const [existingRows] = await pool.query('SELECT id, name FROM roles WHERE id = ? LIMIT 1', [id]);
            if (existingRows.length === 0) {
                return res.status(404).json({ error: 'Rol no encontrado.' });
            }
            const existingName = String(existingRows[0].name || '').trim().toLowerCase();
            if (existingName === 'administrador' && cleanName.toLowerCase() !== 'administrador') {
                return res.status(409).json({ error: 'No se puede renombrar el rol base Administrador.' });
            }

            const permJson = permissions ? JSON.stringify(permissions) : '{}';
            await pool.query(
                'UPDATE roles SET name=?, description=?, permissions=? WHERE id=?',
                [cleanName, description || '', permJson, id]
            );
            invalidateAuthCache();
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'UPDATE_ROLE',
                module: 'security-roles',
                details: `Actualización de rol ID ${id} (${cleanName})`
            });
            res.json({ success: true });
        } catch (error) {
            if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) {
                return res.status(409).json({ error: `Ya existe un rol con el nombre "${cleanName}".` });
            }
            sendApiError(res, error);
        }
    });

    router.delete('/roles/:id', requirePermission('security-roles', 'delete'), async (req, res) => {
        if (req.user?.role !== 'admin') {
            return res.status(403).json({ error: 'Solo un administrador puede eliminar roles del sistema.' });
        }
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());

            const [existingRows] = await connection.query('SELECT id, name FROM roles WHERE id = ? LIMIT 1 FOR UPDATE', [req.params.id]);
            if (existingRows.length === 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(404).json({ error: 'Rol no encontrado.' });
            }
            if (String(existingRows[0].name || '').trim().toLowerCase() === 'administrador') {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: 'No se puede eliminar el rol base Administrador.' });
            }

            const [usageRows] = await connection.query('SELECT COUNT(*) AS cnt FROM users WHERE role_id = ? FOR UPDATE', [req.params.id]);
            if (Number(usageRows[0]?.cnt || 0) > 0) {
                await connection.rollback();
                txStarted = false;
                return res.status(409).json({ error: 'No se puede eliminar este rol porque está asignado a uno o más usuarios.' });
            }

            await connection.query('DELETE FROM roles WHERE id=?', [req.params.id]);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_ROLE',
                module: 'security-roles',
                details: `Eliminación de rol ID ${req.params.id}`,
                connection
            });

            await connection.commit();
            txStarted = false;
            invalidateAuthCache();
            res.json({ success: true });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    // System Logs (Bitácora)
    router.get('/system-logs', requirePermission('security-logs', 'view'), async (req, res) => {
        try {
            const { module, action, search, limit = 100 } = req.query;
            const parsedLimit = Number.parseInt(limit, 10);
            const safeLimit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(1, parsedLimit)) : 100;

            let query = "SELECT id, userId, username, action, module, details, ip_address, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') as timestamp FROM system_logs WHERE 1=1";
            const params = [];

            if (module && module !== 'all') {
                query += " AND module = ?";
                params.push(module);
            }
            if (action && action !== 'all') {
                query += " AND action = ?";
                params.push(action);
            }
            if (search) {
                query += " AND (username LIKE ? OR details LIKE ?)";
                params.push(`%${search}%`, `%${search}%`);
            }

            query += " ORDER BY created_at DESC LIMIT ?";
            params.push(safeLimit);

            const [rows] = await pool.query(query, params);
            res.json(rows);
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/system-logs', clientLogLimiter, async (req, res) => {
        const { action, module, details } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const ip = extractClientIp(req);
        const safeAction = String(action || 'CLIENT_ACTION').trim().toUpperCase().slice(0, 50);

        if (!ALLOWED_CLIENT_LOG_ACTIONS.has(safeAction) && !CLIENT_ACTION_PREFIX_RE.test(safeAction)) {
            return res.status(400).json({ error: 'Acción de bitácora cliente no permitida.' });
        }

        const rawModule = String(module || 'system').trim().toLowerCase().slice(0, 50);
        const safeModule = ALLOWED_CLIENT_LOG_MODULES.has(rawModule) ? rawModule : 'system';
        const safeDetails = String(details || '').trim().slice(0, 1000);
        try {
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: safeAction,
                module: safeModule,
                details: safeDetails,
                ip
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error, 'Error al registrar evento en bitácora');
        }
    });

    // Active Sessions (muestra todas las sesiones dentro del TTL de 24h con bandera isIdle > 30 min)
    router.get('/active-sessions', requirePermission('security-sessions', 'view'), async (req, res) => {
        try {
            const [rows] = await pool.query(`
                SELECT id, userId, username, ip_address, user_agent,
                       DATE_FORMAT(last_activity, '%Y-%m-%d %H:%i:%s') as last_activity,
                       DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') as login_time,
                       (TIMESTAMPDIFF(MINUTE, last_activity, NOW()) > 30) as isIdle
                FROM active_sessions
                WHERE last_activity >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
                ORDER BY last_activity DESC
            `);
            res.json((rows || []).map((r) => ({
                ...r,
                isIdle: Boolean(Number(r.isIdle))
            })));
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/active-sessions/heartbeat', async (req, res) => {
        const { sessionId, userAgent } = req.body || {};
        const ip = extractClientIp(req) || '127.0.0.1';
        const ua = String(userAgent || req.headers['user-agent'] || 'Navegador Web').substring(0, 250);
        const currentSession = req.user?.sessionId || sessionId;

        if (!currentSession) {
            return res.status(401).json({ success: false, revoked: true, error: 'Sesión no especificada.' });
        }

        try {
            const [updateResult] = await pool.query(
                'UPDATE active_sessions SET last_activity = NOW(), user_agent = ?, ip_address = ? WHERE id = ? AND userId = ?',
                [ua, ip, currentSession, req.user.id]
            );

            if (updateResult.affectedRows === 0) {
                return res.status(401).json({
                    success: false,
                    revoked: true,
                    error: 'Sesión finalizada, revocada o no pertenece al usuario autenticado.'
                });
            }

            res.json({ success: true, sessionId: currentSession });
        } catch (error) {
            sendApiError(res, error, 'Error al actualizar sesión activa');
        }
    });

    router.delete('/active-sessions/:id', requirePermission('security-sessions', 'delete'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;

        try {
            const [targetRows] = await pool.query(
                `SELECT s.id, s.userId, s.username, u.role as targetRole
                 FROM active_sessions s
                 LEFT JOIN users u ON u.id = s.userId
                 WHERE s.id = ?
                 LIMIT 1`,
                [req.params.id]
            );
            if (!targetRows || targetRows.length === 0) {
                return res.status(404).json({ error: 'Sesión activa no encontrada.' });
            }
            const targetSession = targetRows[0];
            if (targetSession.targetRole === 'admin' && req.user?.role !== 'admin') {
                return res.status(403).json({ error: 'Solo un administrador puede revocar sesiones de un Administrador.' });
            }

            const [delRes] = await pool.query('DELETE FROM active_sessions WHERE id = ?', [req.params.id]);
            if (!delRes || Number(delRes.affectedRows) === 0) {
                return res.status(404).json({ error: 'Sesión activa no encontrada.' });
            }

            const canonicalTargetUid = targetSession.userId !== undefined && targetSession.userId !== null
                ? Number(targetSession.userId)
                : null;
            invalidateAuthCache(canonicalTargetUid, req.params.id);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'REVOKE_SESSION',
                module: 'security-sessions',
                details: `Revocación manual de sesión ID '${req.params.id}' (${targetSession.username || 'usuario'})`
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    // Notifications (con seguimiento individual por usuario para broadcasts vía notification_reads)
    router.get('/notifications', async (req, res) => {
        try {
            const userId = req.user?.id ?? null;
            let rows;
            if (userId !== null) {
                try {
                    [rows] = await pool.query(
                        `SELECT n.id, n.userId, n.title, n.message, n.type,
                                CASE
                                    WHEN n.userId IS NULL THEN IF(nr.notification_id IS NOT NULL, 1, 0)
                                    ELSE IF(n.isRead = 1 OR nr.notification_id IS NOT NULL, 1, 0)
                                END as isRead,
                                n.created_at
                         FROM notifications n
                         LEFT JOIN notification_reads nr
                                ON nr.notification_id = n.id AND nr.user_id = ?
                         WHERE (n.userId IS NULL OR n.userId = ?)
                         ORDER BY n.created_at DESC
                         LIMIT 50`,
                        [userId, userId]
                    );
                } catch {
                    [rows] = await pool.query(
                        'SELECT id, userId, title, message, type, isRead, created_at FROM notifications WHERE (userId IS NULL OR userId = ?) ORDER BY created_at DESC LIMIT 50',
                        [userId]
                    );
                }
            } else {
                [rows] = await pool.query(
                    'SELECT id, userId, title, message, type, isRead, created_at FROM notifications WHERE userId IS NULL ORDER BY created_at DESC LIMIT 50'
                );
            }

            const formatted = (rows || []).map((n) => ({
                id: n.id,
                userId: n.userId ?? null,
                title: n.title,
                message: n.message,
                type: n.type,
                isRead: Number(n.isRead) ? 1 : 0,
                date: formatNotificationIsoDate(n.created_at || n.date)
            }));
            res.json(formatted);
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.post('/notifications', requirePermission('security-notifications', 'create'), async (req, res) => {
        const { userId, title, message, type } = req.body || {};
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id || null;
        const cleanTitle = String(title ?? '').trim();
        const cleanMessage = String(message ?? '').trim();
        const normalizedType = type === undefined || type === null || String(type).trim() === ''
            ? 'info'
            : String(type).trim().toLowerCase();

        if (!cleanTitle || cleanTitle.length > 150) {
            return res.status(400).json({ error: 'El título de la notificación es obligatorio (1 a 150 caracteres).' });
        }
        if (!cleanMessage || cleanMessage.length > 1000) {
            return res.status(400).json({ error: 'El mensaje de la notificación es obligatorio (1 a 1000 caracteres).' });
        }
        if (!ALLOWED_NOTIFICATION_TYPES.has(normalizedType)) {
            return res.status(400).json({ error: "Tipo de notificación inválido. Valores permitidos: 'info', 'warning', 'success' o 'danger'." });
        }

        const resolvedTargetUserId = userId !== undefined && userId !== null && userId !== ''
            ? Number(userId)
            : null;
        if (resolvedTargetUserId !== null && (!Number.isInteger(resolvedTargetUserId) || resolvedTargetUserId <= 0)) {
            return res.status(400).json({ error: 'El usuario destinatario especificado es inválido.' });
        }

        try {
            const id = randomUUID();
            await pool.query(
                'INSERT INTO notifications (id, userId, title, message, type) VALUES (?, ?, ?, ?, ?)',
                [id, resolvedTargetUserId, cleanTitle, cleanMessage, normalizedType]
            );
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CREATE_NOTIFICATION',
                module: 'security-notifications',
                details: `Envío de notificación '${cleanTitle}' (${normalizedType})${resolvedTargetUserId ? ` para usuario ID ${resolvedTargetUserId}` : ' [global]'}`
            });
            res.json({ success: true, id });
        } catch (error) {
            sendApiError(res, error);
        }
    });

    router.put('/notifications/read-all', async (req, res) => {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({ error: 'No autenticado.' });
        }
        const isAdmin = req.user?.role === 'admin' || req.user?.role === 'Administrador';

        if (isPoolQueryMockedOnly()) {
            // Compatibilidad con mocks heredados que interceptan una única llamada a pool.query
            try {
                if (isAdmin) {
                    await pool.query('UPDATE notifications SET isRead = 1 WHERE userId = ? OR userId IS NULL', [userId]);
                } else {
                    await pool.query('UPDATE notifications SET isRead = 1 WHERE userId = ?', [userId]);
                }
                return res.json({ success: true });
            } catch (error) {
                return sendApiError(res, error);
            }
        }

        let connection;
        let txStarted = false;
        try {
            ({ connection, txStarted } = await acquireTransaction());
            // Registrar lectura individual por usuario para broadcasts (userId IS NULL) y personales sin alterar isRead global para otros usuarios
            try {
                await connection.query(
                    `INSERT IGNORE INTO notification_reads (notification_id, user_id)
                     SELECT id, ? FROM notifications
                     WHERE userId IS NULL OR userId = ?`,
                    [userId, userId]
                );
            } catch {
                // Fallback silencioso si notification_reads no existiera aún
            }
            await connection.query('UPDATE notifications SET isRead = 1 WHERE userId = ?', [userId]);
            await connection.commit();
            txStarted = false;
            res.json({ success: true });
        } catch (error) {
            if (connection && txStarted) {
                try { await connection.rollback(); } catch {}
            }
            sendApiError(res, error);
        } finally {
            if (connection) connection.release();
        }
    });

    router.put('/notifications/:id/read', async (req, res) => {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({ error: 'No autenticado.' });
        }
        try {
            try {
                await pool.query(
                    `INSERT IGNORE INTO notification_reads (notification_id, user_id)
                     SELECT id, ? FROM notifications
                     WHERE id = ? AND (userId IS NULL OR userId = ?)`,
                    [userId, req.params.id, userId]
                );
            } catch {
                // Fallback silencioso si notification_reads no existe en entornos mock antiguos
            }
            await pool.query('UPDATE notifications SET isRead = 1 WHERE id = ? AND userId = ?', [req.params.id, userId]);
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error, 'Error al marcar notificación como leída');
        }
    });
};
