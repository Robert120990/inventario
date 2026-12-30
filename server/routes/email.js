import { randomUUID } from 'node:crypto';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import pool from '../db.js';
import { hasModulePermission, invalidateAuthCache } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permissions.js';
import {
    logSystemEvent,
    safeJsonParse,
    sendApiError
} from '../utils/helpers.js';

const getEmailService = async () => import('../services/emailService.js');
const getEmailAiService = async () => import('../services/emailAiService.js');
const MAX_SIGNATURE_HTML_BYTES = 100 * 1024; // 100 KB

const emailRateLimitKeyGenerator = (req) => {
    if (req.user?.id !== undefined && req.user?.id !== null) {
        return String(req.user.id);
    }
    return ipKeyGenerator(req.ip || req.socket?.remoteAddress || '0.0.0.0');
};

const emailTestLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    keyGenerator: emailRateLimitKeyGenerator,
    message: { error: 'Demasiadas pruebas de conexión de correo. Intenta nuevamente en unos minutos.' },
    standardHeaders: true,
    legacyHeaders: false
});

const emailSendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    keyGenerator: emailRateLimitKeyGenerator,
    message: { error: 'Límite temporal de envíos de correo alcanzado. Intenta nuevamente en unos minutos.' },
    standardHeaders: true,
    legacyHeaders: false
});

const emailNotifyCheckLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 240,
    keyGenerator: emailRateLimitKeyGenerator,
    message: { error: 'Demasiadas verificaciones de notificaciones de correo. Reintentando luego.' },
    standardHeaders: true,
    legacyHeaders: false
});

const emailContactsSyncLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    keyGenerator: emailRateLimitKeyGenerator,
    message: { error: 'Demasiadas sincronizaciones de contactos seguidas. Intenta nuevamente en unos minutos.' },
    standardHeaders: true,
    legacyHeaders: false
});

const emailAiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyGenerator: emailRateLimitKeyGenerator,
    message: { error: 'Demasiadas consultas al Copiloto IA en poco tiempo. Intenta nuevamente en unos minutos.' },
    standardHeaders: true,
    legacyHeaders: false
});

const ENTITY_MODULE_MAP = {
    daily_cut: 'summary2',
    insurance_cut: 'insurance',
    summary: 'summary',
    movement: 'movements',
    movements_list: 'movements'
};

const FALLBACK_GLOBAL_SETTINGS = {
    defaultImapHost: 'box5644.bluehost.com',
    defaultImapPort: 993,
    defaultImapSecure: true,
    defaultSmtpHost: 'box5644.bluehost.com',
    defaultSmtpPort: 465,
    defaultSmtpSecure: true,
    maxAttachmentMb: 10,
    maxAttachmentsCount: 10,
    allowInlineImages: true,
    defaultSaveToSent: true,
    allowedRecipientDomains: [],
    defaultSignature: '',
    defaultSignatureHtml: ''
};

const FALLBACK_PREFERENCES = {
    saveToSent: true,
    sentFolder: '',
    trashFolder: '',
    inboxLimit: 30,
    autoRefreshMinutes: 0,
    autoIncludeTable: false,
    pushNotifyIncoming: true,
    pushNotifyFailed: true,
    pushSoundEnabled: true,
    pushCheckIntervalMinutes: 1
};

export const hasCredentialTargetChanged = (existing, {
    email,
    authUsername,
    imapHost,
    smtpHost,
    imapPort,
    smtpPort,
    imapSecure,
    smtpSecure,
    imapTlsReject,
    smtpTlsReject
}) => {
    if (!existing) return false;
    const norm = (v) => String(v || '').trim().toLowerCase();
    const normBool = (v, fallback = true) => (
        v === undefined || v === null
            ? fallback
            : (v !== false && v !== 0 && v !== '0')
    );
    const normPort = (v, fallback) => {
        const n = Number.parseInt(String(v ?? fallback), 10);
        return Number.isInteger(n) ? n : fallback;
    };
    const prevAuth = norm(existing.auth_username || existing.email);
    const nextAuth = norm(authUsername || email || existing.auth_username || existing.email);
    if (imapHost && existing.imap_host && norm(imapHost) !== norm(existing.imap_host)) return true;
    if (smtpHost && existing.smtp_host && norm(smtpHost) !== norm(existing.smtp_host)) return true;
    if (nextAuth && prevAuth && nextAuth !== prevAuth) return true;
    if (email && existing.email && norm(email) !== norm(existing.email)) return true;
    if (imapPort !== undefined && existing.imap_port !== undefined && normPort(imapPort, 993) !== normPort(existing.imap_port, 993)) return true;
    if (smtpPort !== undefined && existing.smtp_port !== undefined && normPort(smtpPort, 465) !== normPort(existing.smtp_port, 465)) return true;
    if (imapSecure !== undefined && existing.imap_secure !== undefined && normBool(imapSecure, true) !== normBool(existing.imap_secure, true)) return true;
    if (smtpSecure !== undefined && existing.smtp_secure !== undefined && normBool(smtpSecure, true) !== normBool(existing.smtp_secure, true)) return true;
    if (imapTlsReject !== undefined && normBool(imapTlsReject, true) !== normBool(existing.imap_tls_reject_unauthorized, true)) return true;
    if (smtpTlsReject !== undefined && normBool(smtpTlsReject, true) !== normBool(existing.smtp_tls_reject_unauthorized, true)) return true;
    return false;
};

const requireEmailOrExportAccess = (mode = 'view') => (req, res, next) => {
    if (!req.user) {
        return res.status(401).json({ error: 'Sesión requerida.' });
    }
    if (String(req.user.role || '').toLowerCase() === 'admin') {
        return next();
    }

    const perms = req.user.permissions || {};
    const hasEmailAccess = mode === 'send'
        ? hasModulePermission(perms, 'email', 'create')
        : (mode === 'manage'
            ? (hasModulePermission(perms, 'email', 'edit') || hasModulePermission(perms, 'email', 'create'))
            : hasModulePermission(perms, 'email', 'view'));

    if (hasEmailAccess) {
        return next();
    }

    if (mode === 'manage') {
        return res.status(403).json({
            error: 'Acceso denegado. Se requiere permiso de creación o edición en el módulo de correo para configurar o probar cuentas.'
        });
    }

    if (mode === 'send') {
        const entityType = String(req.body?.entityType || '').trim();
        const mappedModule = ENTITY_MODULE_MAP[entityType];
        const hasAttachments = Array.isArray(req.body?.attachments) && req.body.attachments.length > 0;
        if (mappedModule && hasModulePermission(perms, mappedModule, 'export') && (hasAttachments || hasModulePermission(perms, 'email', 'view'))) {
            return next();
        }
        return res.status(403).json({
            error: 'Acceso denegado. Se requiere permiso de envío de correo o exportación con documento del módulo correspondiente.'
        });
    }

    const canExportAnyDoc = ['summary2', 'insurance', 'movements', 'summary']
        .some((mod) => hasModulePermission(perms, mod, 'export'));
    if (canExportAnyDoc) {
        return next();
    }

    return res.status(403).json({
        error: 'Acceso denegado. No tienes permisos para usar el módulo de correo.'
    });
};

const loadEmailGlobalSettings = async () => {
    try {
        const [rows] = await pool.query(
            "SELECT config_value FROM system_config WHERE config_key = 'email_global_settings' LIMIT 1"
        );
        if (rows && rows.length > 0 && rows[0].config_value) {
            const parsed = safeJsonParse(rows[0].config_value, {});
            const svc = await getEmailService();
            return svc.normalizeEmailGlobalSettings(parsed);
        }
    } catch {
        // Fallback seguro si system_config aún no existe o en tests mockeados
    }
    return { ...FALLBACK_GLOBAL_SETTINGS };
};

const loadUserEmailAccount = async (userId) => {
    const [rows] = await pool.query(
        'SELECT * FROM user_email_accounts WHERE userId = ? ORDER BY updated_at DESC LIMIT 1',
        [userId]
    );
    return rows && rows.length > 0 ? rows[0] : null;
};

const loadUserAssignedEmail = async (userId, fallbackEmail = null) => {
    try {
        const [rows] = await pool.query('SELECT email FROM users WHERE id = ? LIMIT 1', [userId]);
        if (rows && rows.length > 0 && rows[0].email) {
            return String(rows[0].email).trim().toLowerCase();
        }
    } catch {
        // Fallback seguro si la consulta está mockeada parcialmente en pruebas unitarias
    }
    return fallbackEmail ? String(fallbackEmail).trim().toLowerCase() : null;
};

const parseAccountPreferences = (row, globalSettings = FALLBACK_GLOBAL_SETTINGS) => {
    const parsed = safeJsonParse(row?.preferences_json, null);
    if (parsed && typeof parsed === 'object') {
        const pushIntervalRaw = parsed.pushCheckIntervalMinutes === undefined || parsed.pushCheckIntervalMinutes === null
            ? FALLBACK_PREFERENCES.pushCheckIntervalMinutes
            : Number(parsed.pushCheckIntervalMinutes);
        return {
            ...FALLBACK_PREFERENCES,
            saveToSent: parsed.saveToSent !== false,
            sentFolder: String(parsed.sentFolder || ''),
            trashFolder: String(parsed.trashFolder || ''),
            inboxLimit: Math.min(Math.max(Number.parseInt(parsed.inboxLimit, 10) || 30, 10), 50),
            autoRefreshMinutes: [0, 2, 5, 10].includes(Number(parsed.autoRefreshMinutes)) ? Number(parsed.autoRefreshMinutes) : 0,
            autoIncludeTable: Boolean(parsed.autoIncludeTable),
            pushNotifyIncoming: parsed.pushNotifyIncoming !== false,
            pushNotifyFailed: parsed.pushNotifyFailed !== false,
            pushSoundEnabled: parsed.pushSoundEnabled !== false,
            pushCheckIntervalMinutes: [0, 0.5, 1, 2, 5, 10].includes(pushIntervalRaw)
                ? pushIntervalRaw
                : FALLBACK_PREFERENCES.pushCheckIntervalMinutes
        };
    }
    return {
        ...FALLBACK_PREFERENCES,
        saveToSent: globalSettings.defaultSaveToSent !== false
    };
};

const toPublicAccountDto = (row, globalSettings = FALLBACK_GLOBAL_SETTINGS, userContext = null) => {
    const preferences = parseAccountPreferences(row, globalSettings);
    const assignedEmail = String(userContext?.assignedEmail || row?.email || '').trim().toLowerCase();
    if (!row) {
        return {
            isConfigured: false,
            userId: userContext?.id ?? null,
            username: userContext?.username || '',
            assigned_email: assignedEmail,
            email: assignedEmail,
            display_name: '',
            auth_username: '',
            reply_to: '',
            imap_host: globalSettings.defaultImapHost || FALLBACK_GLOBAL_SETTINGS.defaultImapHost,
            imap_port: Number(globalSettings.defaultImapPort || 993),
            imap_secure: globalSettings.defaultImapSecure !== false,
            imap_tls_reject_unauthorized: true,
            smtp_host: globalSettings.defaultSmtpHost || FALLBACK_GLOBAL_SETTINGS.defaultSmtpHost,
            smtp_port: Number(globalSettings.defaultSmtpPort || 465),
            smtp_secure: globalSettings.defaultSmtpSecure !== false,
            smtp_tls_reject_unauthorized: true,
            default_to: '',
            default_cc: '',
            default_bcc: '',
            signature: '',
            signature_html: '',
            preferences,
            templates: {},
            contacts: [],
            globalSettings,
            hasPassword: false
        };
    }

    const templates = safeJsonParse(row.templates_json, {}) || {};
    const contacts = safeJsonParse(row.contacts_json, []) || [];

    return {
        isConfigured: Boolean(row.email && row.password),
        id: row.id,
        userId: userContext?.id ?? row.userId ?? null,
        username: userContext?.username || '',
        assigned_email: assignedEmail,
        email: row.email || assignedEmail || '',
        display_name: row.display_name || '',
        auth_username: row.auth_username || '',
        reply_to: row.reply_to || '',
        imap_host: row.imap_host || globalSettings.defaultImapHost,
        imap_port: Number(row.imap_port || globalSettings.defaultImapPort || 993),
        imap_secure: row.imap_secure !== 0 && row.imap_secure !== false,
        imap_tls_reject_unauthorized: row.imap_tls_reject_unauthorized !== 0 && row.imap_tls_reject_unauthorized !== false,
        smtp_host: row.smtp_host || globalSettings.defaultSmtpHost,
        smtp_port: Number(row.smtp_port || globalSettings.defaultSmtpPort || 465),
        smtp_secure: row.smtp_secure !== 0 && row.smtp_secure !== false,
        smtp_tls_reject_unauthorized: row.smtp_tls_reject_unauthorized !== 0 && row.smtp_tls_reject_unauthorized !== false,
        default_to: row.default_to || '',
        default_cc: row.default_cc || '',
        default_bcc: row.default_bcc || '',
        signature: row.signature || '',
        signature_html: row.signature_html || '',
        preferences,
        templates: typeof templates === 'object' && !Array.isArray(templates) ? templates : {},
        contacts: Array.isArray(contacts) ? contacts : [],
        globalSettings,
        hasPassword: Boolean(row.password),
        updated_at: row.updated_at || null
    };
};

export const registerEmailRoutes = (router) => {
    // 1. Obtener configuración completa de correo del usuario autenticado (sin IDOR ni exposición de contraseña)
    router.get('/email/config', requireEmailOrExportAccess('view'), async (req, res) => {
        try {
            const [account, globalSettings, assignedEmail] = await Promise.all([
                loadUserEmailAccount(req.user.id),
                loadEmailGlobalSettings(),
                loadUserAssignedEmail(req.user.id, req.user.email || null)
            ]);
            res.json(toPublicAccountDto(account, globalSettings, {
                id: req.user.id,
                username: req.user.username,
                assignedEmail
            }));
        } catch (error) {
            sendApiError(res, error, 'Error al consultar configuración de correo');
        }
    });

    // 2. Guardar o actualizar configuración completa IMAP/SMTP, firma, preferencias, plantillas y contactos
    router.post('/email/config', requireEmailOrExportAccess('manage'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id;
        const isAdminActor = String(req.user?.role || '').toLowerCase() === 'admin';

        try {
            const svc = await getEmailService();
            const body = req.body || {};
            const email = String(body.email || '').trim().toLowerCase();
            if (!svc.isValidEmailAddress(email)) {
                return res.status(400).json({ error: 'Ingresa una dirección de correo electrónico válida.' });
            }

            // Verificar que el correo pertenezca exclusivamente a este usuario y no esté asignado a otra cuenta
            const currentAssignedEmail = await loadUserAssignedEmail(actorId, req.user?.email || null);
            if (currentAssignedEmail && currentAssignedEmail !== email && !isAdminActor) {
                return res.status(403).json({
                    error: `Tu cuenta de usuario tiene asignado el correo "${currentAssignedEmail}". Solo un administrador puede cambiar el correo asignado a tu usuario.`
                });
            }

            const [dupUsers] = await pool.query(
                'SELECT id, username FROM users WHERE LOWER(email) = LOWER(?) AND id != ? LIMIT 5',
                [email, actorId]
            );
            const conflictUser = (dupUsers || []).find((r) => Number(r.id) !== Number(actorId));
            if (conflictUser) {
                return res.status(409).json({
                    error: `El correo "${email}" ya está asignado a otro usuario del sistema.`
                });
            }

            const [dupUsernames] = await pool.query(
                'SELECT id, username FROM users WHERE LOWER(username) = LOWER(?) AND id != ? LIMIT 5',
                [email, actorId]
            );
            const conflictUsername = (dupUsernames || []).find((r) => Number(r.id) !== Number(actorId));
            if (conflictUsername) {
                return res.status(409).json({
                    error: `El correo "${email}" coincide con el nombre de usuario de otra cuenta del sistema.`
                });
            }

            const [dupAccounts] = await pool.query(
                'SELECT userId, email FROM user_email_accounts WHERE LOWER(email) = LOWER(?) AND userId != ? LIMIT 5',
                [email, actorId]
            );
            const conflictAccount = (dupAccounts || []).find((r) => Number(r.userId) !== Number(actorId));
            if (conflictAccount) {
                return res.status(409).json({
                    error: `El correo "${email}" ya está vinculado a la bandeja de otro usuario.`
                });
            }

            const replyToRaw = String(body.reply_to || '').trim();
            if (replyToRaw && !svc.isValidEmailAddress(replyToRaw)) {
                return res.status(400).json({ error: 'La dirección "Responder a (Reply-To)" no es válida.' });
            }

            const imapHostCheck = svc.validateMailHost(body.imap_host);
            if (!imapHostCheck.valid) {
                return res.status(400).json({ error: `IMAP: ${imapHostCheck.error}` });
            }
            const smtpHostCheck = svc.validateMailHost(body.smtp_host);
            if (!smtpHostCheck.valid) {
                return res.status(400).json({ error: `SMTP: ${smtpHostCheck.error}` });
            }

            const imapPort = svc.validatePort(body.imap_port, 993, 'imap');
            const smtpPort = svc.validatePort(body.smtp_port, 465, 'smtp');
            const imapSecure = body.imap_secure === false || body.imap_secure === 0 || body.imap_secure === '0' ? 0 : 1;
            const smtpSecure = body.smtp_secure === false || body.smtp_secure === 0 || body.smtp_secure === '0' ? 0 : 1;
            const imapTlsReject = body.imap_tls_reject_unauthorized === false || body.imap_tls_reject_unauthorized === 0 || body.imap_tls_reject_unauthorized === '0' ? 0 : 1;
            const smtpTlsReject = body.smtp_tls_reject_unauthorized === false || body.smtp_tls_reject_unauthorized === 0 || body.smtp_tls_reject_unauthorized === '0' ? 0 : 1;

            const displayName = svc.sanitizeHeaderValue(body.display_name || '', 150);
            const authUsername = svc.sanitizeHeaderValue(body.auth_username || '', 150);
            const replyTo = replyToRaw ? svc.sanitizeHeaderValue(replyToRaw, 150) : '';

            const defaultToCheck = svc.parseEmailList(body.default_to, { required: false, fieldLabel: 'Destinatarios por defecto' });
            if (!defaultToCheck.valid) {
                return res.status(400).json({ error: defaultToCheck.error });
            }
            const defaultCcCheck = svc.parseEmailList(body.default_cc, { required: false, fieldLabel: 'CC por defecto' });
            if (!defaultCcCheck.valid) {
                return res.status(400).json({ error: defaultCcCheck.error });
            }
            const defaultBccCheck = svc.parseEmailList(body.default_bcc, { required: false, fieldLabel: 'CCO por defecto' });
            if (!defaultBccCheck.valid) {
                return res.status(400).json({ error: defaultBccCheck.error });
            }

            const defaultTo = defaultToCheck.emails.join(', ').slice(0, 500);
            const defaultCc = defaultCcCheck.emails.join(', ').slice(0, 500);
            const defaultBcc = defaultBccCheck.emails.join(', ').slice(0, 500);

            const existing = await loadUserEmailAccount(actorId);
            const rawPassword = body.password !== undefined && body.password !== null ? String(body.password) : '';

            if (!rawPassword && !existing?.password) {
                return res.status(400).json({ error: 'La contraseña o contraseña de aplicación es obligatoria.' });
            }

            if (!rawPassword && existing && hasCredentialTargetChanged(existing, {
                email,
                authUsername,
                imapHost: imapHostCheck.host,
                smtpHost: smtpHostCheck.host,
                imapPort,
                smtpPort,
                imapSecure,
                smtpSecure,
                imapTlsReject,
                smtpTlsReject
            })) {
                return res.status(400).json({
                    error: 'Por seguridad, debes volver a ingresar la contraseña al cambiar el correo, usuario, puerto, cifrado TLS o servidor IMAP/SMTP.'
                });
            }

            const passwordToStore = rawPassword
                ? svc.encryptPassword(rawPassword)
                : existing.password;

            let signatureHtml = existing?.signature_html || '';
            if (body.signature_html !== undefined) {
                const rawSigHtml = String(body.signature_html || '');
                if (Buffer.byteLength(rawSigHtml, 'utf8') > MAX_SIGNATURE_HTML_BYTES) {
                    return res.status(400).json({ error: 'La firma HTML excede el tamaño máximo permitido de 100 KB.' });
                }
                const sanitizedSigHtml = svc.sanitizeOutgoingEmailHtml(rawSigHtml);
                if (Buffer.byteLength(sanitizedSigHtml, 'utf8') > MAX_SIGNATURE_HTML_BYTES) {
                    return res.status(400).json({ error: 'La firma HTML excede el tamaño máximo permitido de 100 KB.' });
                }
                signatureHtml = sanitizedSigHtml;
            }
            const signature = body.signature !== undefined
                ? String(body.signature || '').slice(0, 2000)
                : (signatureHtml ? svc.stripHtmlToText(signatureHtml).slice(0, 2000) : (existing?.signature || ''));

            const mergedPreferences = body.preferences !== undefined
                ? svc.normalizeUserEmailPreferences(body.preferences)
                : svc.normalizeUserEmailPreferences(safeJsonParse(existing?.preferences_json, {}));
            const mergedTemplates = body.templates !== undefined
                ? svc.normalizeUserEmailTemplates(body.templates)
                : svc.normalizeUserEmailTemplates(safeJsonParse(existing?.templates_json, {}));
            const mergedContacts = body.contacts !== undefined
                ? svc.normalizeUserEmailContacts(body.contacts)
                : svc.normalizeUserEmailContacts(safeJsonParse(existing?.contacts_json, []));

            const preferencesJson = JSON.stringify(mergedPreferences);
            const templatesJson = JSON.stringify(mergedTemplates);
            const contactsJson = JSON.stringify(mergedContacts);

            if (existing) {
                await pool.query(
                    `UPDATE user_email_accounts
                     SET email = ?, display_name = ?, auth_username = ?, reply_to = ?, password = ?,
                         imap_host = ?, imap_port = ?, imap_secure = ?, imap_tls_reject_unauthorized = ?,
                         smtp_host = ?, smtp_port = ?, smtp_secure = ?, smtp_tls_reject_unauthorized = ?,
                         default_to = ?, default_cc = ?, default_bcc = ?,
                         signature = ?, signature_html = ?,
                         preferences_json = ?, templates_json = ?, contacts_json = ?
                     WHERE id = ? AND userId = ?`,
                    [
                        email, displayName || null, authUsername || null, replyTo || null, passwordToStore,
                        imapHostCheck.host, imapPort, imapSecure, imapTlsReject,
                        smtpHostCheck.host, smtpPort, smtpSecure, smtpTlsReject,
                        defaultTo || null, defaultCc || null, defaultBcc || null,
                        signature || null, signatureHtml || null,
                        preferencesJson, templatesJson, contactsJson,
                        existing.id, actorId
                    ]
                );
            } else {
                const id = randomUUID();
                await pool.query(
                    `INSERT INTO user_email_accounts
                     (id, userId, email, display_name, auth_username, reply_to, password,
                      imap_host, imap_port, imap_secure, imap_tls_reject_unauthorized,
                      smtp_host, smtp_port, smtp_secure, smtp_tls_reject_unauthorized,
                      default_to, default_cc, default_bcc,
                      signature, signature_html,
                      preferences_json, templates_json, contacts_json)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        id, actorId, email, displayName || null, authUsername || null, replyTo || null, passwordToStore,
                        imapHostCheck.host, imapPort, imapSecure, imapTlsReject,
                        smtpHostCheck.host, smtpPort, smtpSecure, smtpTlsReject,
                        defaultTo || null, defaultCc || null, defaultBcc || null,
                        signature || null, signatureHtml || null,
                        preferencesJson, templatesJson, contactsJson
                    ]
                );
            }

            // Sincronizar correo asignado en la tabla users para garantizar acceso al sistema por correo o usuario
            try {
                await pool.query('UPDATE users SET email = ? WHERE id = ?', [email, actorId]);
                invalidateAuthCache(actorId);
            } catch {
                // Continuar si el entorno de pruebas usa un mock parcial
            }
            svc.clearAttachmentCache?.(actorId);

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CONFIGURE_EMAIL',
                module: 'email',
                details: `Configuración IMAP/SMTP actualizada para '${email}' asignado a usuario '${actor}' (${imapHostCheck.host}:${imapPort} / ${smtpHostCheck.host}:${smtpPort})`
            });

            const [saved, globalSettings] = await Promise.all([
                loadUserEmailAccount(actorId),
                loadEmailGlobalSettings()
            ]);
            res.json({
                success: true,
                config: toPublicAccountDto(saved, globalSettings, {
                    id: actorId,
                    username: actor,
                    assignedEmail: email
                })
            });
        } catch (error) {
            sendApiError(res, error, 'Error al guardar configuración de correo');
        }
    });

    // 3. Desconectar / eliminar configuración de correo del usuario autenticado
    router.delete('/email/config', requireEmailOrExportAccess('manage'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id;
        try {
            const svc = await getEmailService();
            await pool.query('DELETE FROM user_email_accounts WHERE userId = ?', [actorId]);
            svc.clearAttachmentCache?.(actorId);
            const assignedEmail = await loadUserAssignedEmail(actorId, req.user?.email || null);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_EMAIL_CONFIG',
                module: 'email',
                details: 'Cuenta de correo IMAP/SMTP desconectada por el usuario.'
            });
            res.json({ success: true, assigned_email: assignedEmail || '' });
        } catch (error) {
            sendApiError(res, error, 'Error al desconectar cuenta de correo');
        }
    });

    // 4. Probar conexión IMAP y SMTP en paralelo
    router.post('/email/test', emailTestLimiter, requireEmailOrExportAccess('manage'), async (req, res) => {
        try {
            const svc = await getEmailService();
            const body = req.body || {};
            const existing = await loadUserEmailAccount(req.user.id);

            const email = String(body.email || existing?.email || '').trim();
            if (!svc.isValidEmailAddress(email)) {
                return res.status(400).json({ error: 'Dirección de correo electrónico inválida.' });
            }

            const rawPassword = body.password !== undefined && body.password !== null && String(body.password) !== ''
                ? String(body.password)
                : '';

            if (!rawPassword && !existing?.password) {
                return res.status(400).json({ error: 'Ingresa la contraseña para probar la conexión IMAP/SMTP.' });
            }

            const imapHost = String(body.imap_host || existing?.imap_host || '').trim();
            const smtpHost = String(body.smtp_host || existing?.smtp_host || '').trim();
            const imapCheck = svc.validateMailHost(imapHost);
            if (!imapCheck.valid) {
                return res.status(400).json({ error: `IMAP: ${imapCheck.error}` });
            }
            const smtpCheck = svc.validateMailHost(smtpHost);
            if (!smtpCheck.valid) {
                return res.status(400).json({ error: `SMTP: ${smtpCheck.error}` });
            }

            const nextImapPort = svc.validatePort(body.imap_port ?? existing?.imap_port, 993, 'imap');
            const nextSmtpPort = svc.validatePort(body.smtp_port ?? existing?.smtp_port, 465, 'smtp');
            const nextImapSecure = body.imap_secure !== undefined ? body.imap_secure : existing?.imap_secure;
            const nextSmtpSecure = body.smtp_secure !== undefined ? body.smtp_secure : existing?.smtp_secure;
            const nextImapTlsReject = body.imap_tls_reject_unauthorized !== undefined
                ? body.imap_tls_reject_unauthorized
                : existing?.imap_tls_reject_unauthorized;
            const nextSmtpTlsReject = body.smtp_tls_reject_unauthorized !== undefined
                ? body.smtp_tls_reject_unauthorized
                : existing?.smtp_tls_reject_unauthorized;

            if (!rawPassword && existing && hasCredentialTargetChanged(existing, {
                email,
                authUsername: body.auth_username !== undefined ? body.auth_username : existing?.auth_username,
                imapHost: imapCheck.host,
                smtpHost: smtpCheck.host,
                imapPort: nextImapPort,
                smtpPort: nextSmtpPort,
                imapSecure: nextImapSecure,
                smtpSecure: nextSmtpSecure,
                imapTlsReject: nextImapTlsReject,
                smtpTlsReject: nextSmtpTlsReject
            })) {
                return res.status(400).json({
                    error: 'Por seguridad, debes ingresar la contraseña para probar un servidor, puerto, cifrado TLS o usuario distinto al guardado.'
                });
            }

            const testConfig = {
                email,
                auth_username: body.auth_username !== undefined ? body.auth_username : existing?.auth_username,
                plainPassword: rawPassword || undefined,
                password: rawPassword ? undefined : existing.password,
                imap_host: imapCheck.host,
                imap_port: nextImapPort,
                imap_secure: nextImapSecure,
                imap_tls_reject_unauthorized: nextImapTlsReject,
                smtp_host: smtpCheck.host,
                smtp_port: nextSmtpPort,
                smtp_secure: nextSmtpSecure,
                smtp_tls_reject_unauthorized: nextSmtpTlsReject
            };

            const result = await svc.testEmailConnections(testConfig);
            res.json(result);
        } catch (error) {
            sendApiError(res, error, 'Error al probar conexión IMAP/SMTP');
        }
    });

    // 4b. Enviar correo de prueba real vía SMTP
    router.post('/email/test-send', emailTestLimiter, requireEmailOrExportAccess('manage'), async (req, res) => {
        try {
            const svc = await getEmailService();
            const body = req.body || {};
            const existing = await loadUserEmailAccount(req.user.id);
            const globalSettings = await loadEmailGlobalSettings();

            const email = String(body.email || existing?.email || '').trim();
            if (!svc.isValidEmailAddress(email)) {
                return res.status(400).json({ error: 'Dirección de correo electrónico remitente inválida.' });
            }

            const targetTo = String(body.to || email).trim();
            if (!svc.isValidEmailAddress(targetTo)) {
                return res.status(400).json({ error: 'Ingresa un correo destinatario válido para la prueba.' });
            }

            const rawPassword = body.password !== undefined && body.password !== null && String(body.password) !== ''
                ? String(body.password)
                : '';

            if (!rawPassword && !existing?.password) {
                return res.status(400).json({ error: 'Ingresa la contraseña SMTP para enviar el correo de prueba.' });
            }

            const smtpHost = String(body.smtp_host || existing?.smtp_host || '').trim();
            const smtpCheck = svc.validateMailHost(smtpHost);
            if (!smtpCheck.valid) {
                return res.status(400).json({ error: `SMTP: ${smtpCheck.error}` });
            }

            const nextSmtpPort = svc.validatePort(body.smtp_port ?? existing?.smtp_port, 465, 'smtp');
            const nextSmtpSecure = body.smtp_secure !== undefined ? body.smtp_secure : existing?.smtp_secure;
            const nextSmtpTlsReject = body.smtp_tls_reject_unauthorized !== undefined
                ? body.smtp_tls_reject_unauthorized
                : existing?.smtp_tls_reject_unauthorized;

            if (!rawPassword && existing && hasCredentialTargetChanged(existing, {
                email,
                authUsername: body.auth_username !== undefined ? body.auth_username : existing?.auth_username,
                imapHost: existing?.imap_host,
                smtpHost: smtpCheck.host,
                smtpPort: nextSmtpPort,
                smtpSecure: nextSmtpSecure,
                smtpTlsReject: nextSmtpTlsReject
            })) {
                return res.status(400).json({
                    error: 'Por seguridad, debes ingresar la contraseña SMTP para enviar una prueba a través de un servidor, puerto, cifrado TLS o cuenta distinta.'
                });
            }

            const testConfig = {
                email,
                display_name: body.display_name || existing?.display_name || 'Sistema Inventario',
                auth_username: body.auth_username !== undefined ? body.auth_username : existing?.auth_username,
                reply_to: body.reply_to !== undefined ? body.reply_to : existing?.reply_to,
                plainPassword: rawPassword || undefined,
                password: rawPassword ? undefined : existing.password,
                imap_host: body.imap_host || existing?.imap_host || '',
                smtp_host: smtpCheck.host,
                smtp_port: nextSmtpPort,
                smtp_secure: nextSmtpSecure,
                smtp_tls_reject_unauthorized: nextSmtpTlsReject
            };

            const nowStr = new Date().toLocaleString('es-SV');
            const result = await svc.sendEmail(
                testConfig,
                {
                    to: targetTo,
                    subject: 'Prueba de configuración SMTP — Inventario',
                    text: `Este es un correo de prueba enviado desde el módulo de Correo Corporativo (${nowStr}). Si recibiste este mensaje, tu configuración SMTP funciona correctamente.`,
                    html: `<div style="font-family: Arial, sans-serif; color: #1e293b;"><p><strong>Prueba de configuración SMTP exitosa</strong></p><p>Este correo confirma que el envío saliente desde <strong>${email}</strong> (${smtpCheck.host}) funciona correctamente.</p><p style="color:#64748b;font-size:12px;">Fecha y hora: ${nowStr}</p></div>`,
                    saveToSent: false
                },
                { policy: globalSettings, skipSentAppend: true }
            );

            res.json({ success: true, messageId: result.messageId, to: targetTo });
        } catch (error) {
            sendApiError(res, error, 'Error al enviar correo de prueba SMTP');
        }
    });

    // 4c. Políticas globales de correo (lectura general, escritura exclusiva admin)
    router.get('/email/global-settings', requireEmailOrExportAccess('view'), async (_req, res) => {
        try {
            const settings = await loadEmailGlobalSettings();
            res.json({ settings });
        } catch (error) {
            sendApiError(res, error, 'Error al consultar políticas globales de correo');
        }
    });

    router.put('/email/global-settings', requireEmailOrExportAccess('view'), async (req, res) => {
        if (String(req.user?.role || '').toLowerCase() !== 'admin') {
            return res.status(403).json({ error: 'Solo los administradores pueden modificar las políticas globales de correo.' });
        }
        try {
            const svc = await getEmailService();
            const body = req.body || {};

            const imapCheck = svc.validateMailHost(body.defaultImapHost || FALLBACK_GLOBAL_SETTINGS.defaultImapHost);
            if (!imapCheck.valid) {
                return res.status(400).json({ error: `Host IMAP por defecto inválido: ${imapCheck.error}` });
            }
            const smtpCheck = svc.validateMailHost(body.defaultSmtpHost || FALLBACK_GLOBAL_SETTINGS.defaultSmtpHost);
            if (!smtpCheck.valid) {
                return res.status(400).json({ error: `Host SMTP por defecto inválido: ${smtpCheck.error}` });
            }

            if (body.defaultSignatureHtml !== undefined && Buffer.byteLength(String(body.defaultSignatureHtml || ''), 'utf8') > MAX_SIGNATURE_HTML_BYTES) {
                return res.status(400).json({ error: 'La firma corporativa HTML excede el tamaño máximo permitido de 100 KB.' });
            }
            const validatedDefaultImapPort = svc.validatePort(body.defaultImapPort, FALLBACK_GLOBAL_SETTINGS.defaultImapPort, 'imap');
            const validatedDefaultSmtpPort = svc.validatePort(body.defaultSmtpPort, FALLBACK_GLOBAL_SETTINGS.defaultSmtpPort, 'smtp');

            const normalized = svc.normalizeEmailGlobalSettings({
                ...body,
                defaultImapHost: imapCheck.host,
                defaultImapPort: validatedDefaultImapPort,
                defaultSmtpHost: smtpCheck.host,
                defaultSmtpPort: validatedDefaultSmtpPort
            });

            await pool.query(
                `INSERT INTO system_config (config_key, config_value, updated_by)
                 VALUES ('email_global_settings', ?, ?)
                 ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_by = VALUES(updated_by)`,
                [JSON.stringify(normalized), req.user?.username || 'admin']
            );

            await logSystemEvent({
                userId: req.user?.id,
                username: req.user?.username || 'admin',
                action: 'UPDATE_EMAIL_GLOBAL_SETTINGS',
                module: 'email',
                details: `Políticas globales actualizadas (máx. ${normalized.maxAttachmentMb} MB / ${normalized.maxAttachmentsCount} adj., dominios: ${normalized.allowedRecipientDomains.length || 'todos'})`
            });

            res.json({ success: true, settings: normalized });
        } catch (error) {
            sendApiError(res, error, 'Error al guardar políticas globales de correo');
        }
    });

    // 5. Listar carpetas IMAP
    router.get('/email/mailboxes', requirePermission('email', 'view'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const svc = await getEmailService();
            const mailboxes = await svc.fetchMailboxes(account);
            res.json({ mailboxes });
        } catch (error) {
            sendApiError(res, error, 'Error al obtener carpetas IMAP');
        }
    });

    // 6. Listar mensajes de una carpeta IMAP (con paginación offset, búsqueda en servidor y filtros)
    router.get('/email/messages', requirePermission('email', 'view'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const svc = await getEmailService();
            const folder = svc.sanitizeHeaderValue(req.query.folder || 'INBOX', 200) || 'INBOX';
            const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 25, 1), 50);
            const offset = Math.max(Number.parseInt(req.query.offset, 10) || 0, 0);
            const search = String(req.query.search || '').trim();
            const unreadOnly = req.query.unreadOnly === 'true' || req.query.unreadOnly === '1';
            const flaggedOnly = req.query.flaggedOnly === 'true' || req.query.flaggedOnly === '1';

            const page = await svc.fetchFolderMessagesPage(account, folder, {
                limit,
                offset,
                search,
                unreadOnly,
                flaggedOnly
            });
            res.json({
                folder,
                messages: page.messages,
                total: page.total,
                hasMore: page.hasMore,
                nextOffset: page.nextOffset,
                serverFiltered: page.serverFiltered
            });
        } catch (error) {
            sendApiError(res, error, 'Error al leer mensajes IMAP');
        }
    });

    // 6b. Acciones masivas en mensajes IMAP (marcar leídos/no leídos, destacar o eliminar en bloque)
    router.post('/email/messages/bulk', async (req, res) => {
        try {
            if (!req.user) {
                return res.status(401).json({ error: 'Sesión requerida.' });
            }
            const action = String(req.body?.action || '').trim().toLowerCase();
            const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
            const requiredAct = action === 'delete' ? 'delete' : 'edit';
            if (!isAdmin && !hasModulePermission(req.user?.permissions, 'email', requiredAct)) {
                return res.status(403).json({
                    error: action === 'delete'
                        ? 'No tienes permiso para eliminar correos en bloque.'
                        : 'No tienes permiso para modificar el estado de correos en bloque.'
                });
            }

            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const svc = await getEmailService();
            const folder = svc.sanitizeHeaderValue(req.body?.folder || 'INBOX', 200) || 'INBOX';
            const uids = Array.isArray(req.body?.uids) ? req.body.uids : [];
            const prefs = parseAccountPreferences(account);
            const result = await svc.bulkUpdateMessages(
                { ...account, userId: req.user.id, trashFolder: prefs.trashFolder },
                folder,
                uids,
                action
            );
            res.json(result);
        } catch (error) {
            sendApiError(res, error, 'Error al ejecutar acción masiva en correos');
        }
    });

    // 7. Leer detalle de un mensaje IMAP
    router.get('/email/messages/:uid', requirePermission('email', 'view'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const svc = await getEmailService();
            const folder = svc.sanitizeHeaderValue(req.query.folder || 'INBOX', 200) || 'INBOX';
            const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
            const canMarkSeen = isAdmin || hasModulePermission(req.user?.permissions, 'email', 'edit');
            const message = await svc.getMessageDetails(account, folder, req.params.uid, { markSeen: canMarkSeen });
            if (!message) {
                return res.status(404).json({ error: 'Mensaje no encontrado.' });
            }
            res.json({ message });
        } catch (error) {
            sendApiError(res, error, 'Error al descargar contenido del mensaje');
        }
    });

    // 7b. Descargar o previsualizar un archivo adjunto IMAP (completo o por fragmentos binarios <= 3.5 MB para Vercel)
    router.get('/email/messages/:uid/attachments/:index', requirePermission('email', 'view'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const svc = await getEmailService();
            const folder = svc.sanitizeHeaderValue(req.query.folder || 'INBOX', 200) || 'INBOX';
            const attachment = await svc.getMessageAttachment(
                { ...account, userId: req.user.id },
                folder,
                req.params.uid,
                req.params.index
            );
            if (!attachment) {
                return res.status(404).json({ error: 'Archivo adjunto no encontrado en el mensaje.' });
            }

            const MAX_CHUNK_BYTES = 3584 * 1024; // 3.5 MB por fragmento (seguro bajo límite 4.5 MB de Vercel)
            const hasChunkQuery = req.query.offset !== undefined || req.query.length !== undefined;
            const rawOffset = Number.parseInt(String(req.query.offset ?? '0'), 10);
            const safeOffset = Number.isInteger(rawOffset) && rawOffset >= 0 ? Math.min(rawOffset, attachment.size) : 0;
            const rawLen = Number.parseInt(String(req.query.length ?? String(MAX_CHUNK_BYTES)), 10);
            const safeLength = Number.isInteger(rawLen) && rawLen > 0
                ? Math.min(rawLen, MAX_CHUNK_BYTES)
                : MAX_CHUNK_BYTES;

            const slice = hasChunkQuery
                ? attachment.content.subarray(safeOffset, Math.min(attachment.size, safeOffset + safeLength))
                : attachment.content;

            const encodedName = encodeURIComponent(attachment.filename);
            const asciiFallback = attachment.filename.replace(/[^\x20-\x7E]+/g, '_').replace(/["\\;\r\n]/g, '');
            const lowerMime = String(attachment.contentType || '').toLowerCase();
            const isActiveContentType = lowerMime.includes('html') || lowerMime.includes('svg') || lowerMime.includes('javascript') || lowerMime.includes('xml');
            const dispositionMode = (req.query.disposition === 'inline' && !isActiveContentType) ? 'inline' : 'attachment';

            res.setHeader('Content-Type', hasChunkQuery ? 'application/octet-stream' : attachment.contentType);
            res.setHeader('Content-Length', String(slice.length));
            res.setHeader('Content-Disposition', `${dispositionMode}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`);
            res.setHeader('X-Attachment-Total-Bytes', String(attachment.size));
            res.setHeader('X-Attachment-Offset', String(hasChunkQuery ? safeOffset : 0));
            res.setHeader('X-Attachment-Filename', encodedName);
            res.setHeader('X-Attachment-Content-Type', attachment.contentType);
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");

            return res.status(200).send(slice);
        } catch (error) {
            sendApiError(res, error, 'Error al descargar archivo adjunto');
        }
    });

    // 8. Actualizar banderas IMAP (\Seen / \Flagged)
    router.put('/email/messages/:uid/flags', requirePermission('email', 'edit'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const svc = await getEmailService();
            const folder = svc.sanitizeHeaderValue(req.body?.folder || 'INBOX', 200) || 'INBOX';
            const flag = String(req.body?.flag || '\\Seen');
            const add = req.body?.add !== false;
            const result = await svc.toggleMessageFlag(account, folder, req.params.uid, flag, add);
            res.json(result);
        } catch (error) {
            sendApiError(res, error, 'Error al actualizar estado del mensaje');
        }
    });

    // 9. Eliminar mensaje IMAP (mover a papelera si existe)
    router.delete('/email/messages/:uid', requirePermission('email', 'delete'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const svc = await getEmailService();
            const folder = svc.sanitizeHeaderValue(req.query.folder || 'INBOX', 200) || 'INBOX';
            const prefs = parseAccountPreferences(account);
            const result = await svc.deleteMessage(
                { ...account, userId: req.user.id, trashFolder: prefs.trashFolder },
                folder,
                req.params.uid
            );
            svc.clearAttachmentCache?.(req.user.id, folder, req.params.uid);
            res.json(result);
        } catch (error) {
            sendApiError(res, error, 'Error al eliminar el mensaje');
        }
    });

    // 10. Enviar correo SMTP con adjuntos opcionales (cortes, movimientos, archivos)
    router.post('/email/send', emailSendLimiter, requireEmailOrExportAccess('send'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id;
        const body = req.body || {};
        const entityType = body.entityType ? String(body.entityType).trim().slice(0, 50) : null;
        const entityId = body.entityId ? String(body.entityId).trim().slice(0, 64) : null;

        let account = null;
        try {
            const [loadedAccount, globalSettings] = await Promise.all([
                loadUserEmailAccount(actorId),
                loadEmailGlobalSettings()
            ]);
            account = loadedAccount;
            if (!account) {
                return res.status(400).json({
                    error: 'Primero debes configurar tu cuenta de correo IMAP/SMTP para enviar correos.',
                    code: 'EMAIL_NOT_CONFIGURED'
                });
            }

            const prefs = parseAccountPreferences(account, globalSettings);
            const svc = await getEmailService();
            const result = await svc.sendEmail(
                { ...account, sentFolder: prefs.sentFolder },
                {
                    to: body.to,
                    cc: body.cc,
                    bcc: body.bcc,
                    replyTo: body.replyTo || account.reply_to || undefined,
                    subject: body.subject,
                    text: body.text,
                    html: body.html,
                    attachments: body.attachments || [],
                    saveToSent: body.saveToSent !== undefined ? body.saveToSent !== false : prefs.saveToSent
                },
                { policy: globalSettings, sentFolder: prefs.sentFolder }
            );

            const historyId = randomUUID();
            try {
                await pool.query(
                    `INSERT INTO email_send_history
                     (id, userId, username, from_email, to_emails, cc_emails, subject, entity_type, entity_id, attachments_meta, message_id, status, error_message)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SENT', NULL)`,
                    [
                        historyId,
                        actorId,
                        actor,
                        account.email,
                        result.to.join(', '),
                        result.cc.length > 0 ? result.cc.join(', ') : null,
                        result.subject,
                        entityType,
                        entityId,
                        JSON.stringify(result.attachmentsMeta || []),
                        result.messageId
                    ]
                );
            } catch {
                // No fallar el envío ya confirmado si falla el log histórico
            }

            // Captura automática de nuevos destinatarios enviados (To / CC) en la libreta de contactos del usuario
            try {
                const sentRecipients = [...(result.to || []), ...(result.cc || [])]
                    .map((addr) => ({ email: addr, sentCount: 1, recvCount: 0, notes: 'Enviados' }));
                if (sentRecipients.length > 0 && typeof svc.mergeHarvestedContacts === 'function') {
                    const currentContacts = safeJsonParse(account.contacts_json, []) || [];
                    const merged = svc.mergeHarvestedContacts(currentContacts, sentRecipients, {
                        ownEmail: account.email
                    });
                    if (merged.addedCount > 0 || merged.updatedCount > 0) {
                        await pool.query(
                            'UPDATE user_email_accounts SET contacts_json = ? WHERE id = ? AND userId = ?',
                            [JSON.stringify(merged.contacts), account.id, actorId]
                        );
                    }
                }
            } catch {
                // No interrumpir el envío ya confirmado
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'SEND_EMAIL',
                module: entityType && ENTITY_MODULE_MAP[entityType] ? ENTITY_MODULE_MAP[entityType] : 'email',
                details: `Envío de correo '${result.subject}' a ${result.to.join(', ')} (${(result.attachmentsMeta || []).length} adjunto(s))`
            });

            res.json({
                success: true,
                messageId: result.messageId,
                savedToSent: result.savedToSent,
                historyId,
                attachmentsCount: (result.attachmentsMeta || []).length,
                inlineImagesCount: result.inlineImagesCount || 0
            });
        } catch (error) {
            const isClientValidationError = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 500;
            let failedHistoryId = null;
            if (account && !isClientValidationError) {
                try {
                    const historyId = randomUUID();
                    const toStr = Array.isArray(body.to) ? body.to.join(', ') : String(body.to || '');
                    const ccStr = Array.isArray(body.cc) ? body.cc.join(', ') : String(body.cc || '');
                    const subjectStr = String(body.subject || '(Sin asunto)').slice(0, 255);
                    const safeErr = String(error?.message || 'Error al enviar correo').slice(0, 500);
                    await pool.query(
                        `INSERT INTO email_send_history
                         (id, userId, username, from_email, to_emails, cc_emails, subject, entity_type, entity_id, attachments_meta, message_id, status, error_message)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'FAILED', ?)`,
                        [
                            historyId,
                            actorId,
                            actor,
                            account.email,
                            toStr.slice(0, 1000),
                            ccStr ? ccStr.slice(0, 1000) : null,
                            subjectStr,
                            entityType,
                            entityId,
                            JSON.stringify((Array.isArray(body.attachments) ? body.attachments : []).map((a) => ({
                                filename: String(a?.filename || 'adjunto').slice(0, 180),
                                contentType: String(a?.contentType || 'application/octet-stream').slice(0, 120)
                            }))),
                            safeErr
                        ]
                    );
                    failedHistoryId = historyId;

                    // Registrar también alerta persistente en la bandeja de notificaciones del usuario
                    try {
                        const notifId = `email-fail-${randomUUID().slice(0, 32)}`;
                        const notifTitle = `Correo no enviado: ${subjectStr}`.slice(0, 148);
                        const notifMsg = `No se pudo enviar el correo "${subjectStr}" a ${toStr.slice(0, 180) || 'destinatario'} — Motivo: ${safeErr}`.slice(0, 900);
                        await pool.query(
                            'INSERT INTO notifications (id, userId, title, message, type) VALUES (?, ?, ?, ?, ?)',
                            [notifId, actorId, notifTitle, notifMsg, 'danger']
                        );
                    } catch {
                        // No interferir con la respuesta de error principal si la tabla notifications no está disponible
                    }
                } catch {
                    // noop
                }
            }
            sendApiError(
                res,
                error,
                'Error al enviar correo por SMTP',
                500,
                failedHistoryId ? { historyId: failedHistoryId } : null
            );
        }
    });

    // 11. Consultar historial de correos enviados
    router.get('/email/history', requireEmailOrExportAccess('view'), async (req, res) => {
        try {
            const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
            const scopeAll = isAdmin && req.query.scope === 'all';
            const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);

            const [rows] = scopeAll
                ? await pool.query(
                    'SELECT * FROM email_send_history ORDER BY created_at DESC LIMIT ?',
                    [limit]
                )
                : await pool.query(
                    'SELECT * FROM email_send_history WHERE userId = ? ORDER BY created_at DESC LIMIT ?',
                    [req.user.id, limit]
                );

            const history = (rows || []).map((r) => ({
                ...r,
                attachments_meta: safeJsonParse(r.attachments_meta, []) || []
            }));
            res.json({ history });
        } catch (error) {
            sendApiError(res, error, 'Error al consultar historial de envíos');
        }
    });

    // 11b. Verificación ligera de correos nuevos en INBOX y envíos fallidos para notificaciones push
    router.get('/email/notifications/check', emailNotifyCheckLimiter, requireEmailOrExportAccess('view'), async (req, res) => {
        try {
            const [account, globalSettings] = await Promise.all([
                loadUserEmailAccount(req.user.id),
                loadEmailGlobalSettings()
            ]);

            if (!account || !account.email || !account.password) {
                return res.json({
                    configured: false,
                    email: '',
                    latestUid: 0,
                    unseen: 0,
                    newMessages: [],
                    failedEmails: [],
                    serverTime: new Date().toISOString()
                });
            }

            const prefs = parseAccountPreferences(account, globalSettings);
            const rawSinceUid = Number.parseInt(String(req.query.sinceUid ?? '0'), 10);
            const sinceUid = Number.isInteger(rawSinceUid) && rawSinceUid > 0 ? rawSinceUid : 0;
            const rawSinceFailed = String(req.query.sinceFailedAt || '').trim();
            const parsedFailedDate = rawSinceFailed ? new Date(rawSinceFailed) : null;
            const hasValidFailedSince = Boolean(parsedFailedDate && !Number.isNaN(parsedFailedDate.getTime()));

            const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
            const canViewInbox = isAdmin || hasModulePermission(req.user?.permissions, 'email', 'view');

            let dbServerNowIso = new Date().toISOString();
            let dbNowEpochSec = Math.floor(Date.now() / 1000);
            try {
                const [tsRows] = await pool.query(
                    'SELECT UTC_TIMESTAMP(3) AS dbUtcNow, UNIX_TIMESTAMP() AS dbEpochSec'
                );
                const row = tsRows?.[0];
                if (row?.dbUtcNow) {
                    const dt = row.dbUtcNow instanceof Date
                        ? row.dbUtcNow
                        : new Date(`${String(row.dbUtcNow).trim().replace(' ', 'T')}${String(row.dbUtcNow).includes('Z') ? '' : 'Z'}`);
                    if (!Number.isNaN(dt.getTime())) {
                        dbServerNowIso = dt.toISOString();
                        dbNowEpochSec = Math.floor(dt.getTime() / 1000);
                    }
                }
                if (row?.dbEpochSec !== undefined && Number.isFinite(Number(row.dbEpochSec))) {
                    dbNowEpochSec = Math.floor(Number(row.dbEpochSec));
                }
            } catch {
                // Fallback seguro si pool.query está mockeado parcialmente en tests
            }

            let inboxCheck = { initialized: sinceUid === 0, latestUid: sinceUid, unseen: 0, total: 0, newMessages: [] };
            let imapError = null;
            if (canViewInbox && prefs.pushNotifyIncoming !== false) {
                try {
                    const svc = await getEmailService();
                    inboxCheck = await svc.checkNewInboxMessages(account, {
                        sinceUid,
                        maxMessages: 5
                    });
                } catch (err) {
                    imapError = process.env.NODE_ENV === 'production'
                        ? 'No se pudo verificar el buzón IMAP temporalmente.'
                        : String(err?.message || 'Error al verificar buzón IMAP').slice(0, 200);
                }
            }

            let failedEmails = [];
            if (prefs.pushNotifyFailed !== false && hasValidFailedSince) {
                try {
                    // Comparar contra reloj MySQL UTC_TIMESTAMP con ventana de traslape de 5s y tope histórico de 7 días
                    const minAllowedEpochSec = dbNowEpochSec - (7 * 86400);
                    const sinceEpochSec = Math.max(Math.floor(parsedFailedDate.getTime() / 1000) - 5, minAllowedEpochSec);
                    const [failedRows] = await pool.query(
                        `SELECT id, to_emails, subject, error_message, created_at
                         FROM email_send_history
                         WHERE userId = ? AND status = 'FAILED' AND UNIX_TIMESTAMP(created_at) >= ?
                         ORDER BY created_at DESC
                         LIMIT 5`,
                        [req.user.id, sinceEpochSec]
                    );
                    failedEmails = (failedRows || []).map((r) => ({
                        id: r.id,
                        to: r.to_emails || '',
                        subject: r.subject || '(Sin asunto)',
                        error: r.error_message || 'Error al enviar el correo',
                        createdAt: r.created_at || null
                    }));
                } catch {
                    failedEmails = [];
                }
            }

            res.json({
                configured: true,
                email: account.email,
                initialized: Boolean(inboxCheck.initialized),
                latestUid: Number(inboxCheck.latestUid || sinceUid || 0),
                unseen: Number(inboxCheck.unseen || 0),
                newMessages: Array.isArray(inboxCheck.newMessages) ? inboxCheck.newMessages : [],
                failedEmails,
                imapError,
                preferences: prefs,
                serverTime: dbServerNowIso
            });
        } catch (error) {
            sendApiError(res, error, 'Error al verificar notificaciones de correo');
        }
    });

    // 12. Sincronizar contactos desde Enviados y Recibidos (priorizando dominios somoscmi.com y sipesv.com)
    router.post('/email/contacts/sync', emailContactsSyncLimiter, requireEmailOrExportAccess('manage'), async (req, res) => {
        const actorId = req.user?.id;
        const actor = req.user?.username || 'Sistema';
        try {
            const [account, globalSettings] = await Promise.all([
                loadUserEmailAccount(actorId),
                loadEmailGlobalSettings()
            ]);
            if (!account) {
                return res.status(400).json({
                    error: 'Primero debes configurar tu cuenta de correo IMAP/SMTP para importar contactos.',
                    code: 'EMAIL_NOT_CONFIGURED'
                });
            }

            const prefs = parseAccountPreferences(account, globalSettings);
            const svc = await getEmailService();
            const body = req.body || {};
            const scanResult = await svc.syncContactsFromMailbox(
                { ...account, sentFolder: prefs.sentFolder },
                {
                    sentFolder: prefs.sentFolder,
                    sentLimit: Math.min(Math.max(Number(body.sentLimit) || 350, 50), 1000),
                    inboxLimit: Math.min(Math.max(Number(body.inboxLimit) || 250, 50), 800),
                    includePrioritySearch: body.includePrioritySearch !== false,
                    maxPrioritySearchHits: 400
                }
            );

            const currentContacts = safeJsonParse(account.contacts_json, []) || [];
            const merged = svc.mergeHarvestedContacts(currentContacts, scanResult.harvested, {
                ownEmail: account.email
            });

            await pool.query(
                'UPDATE user_email_accounts SET contacts_json = ? WHERE id = ? AND userId = ?',
                [JSON.stringify(merged.contacts), account.id, actorId]
            );

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'SYNC_EMAIL_CONTACTS',
                module: 'email',
                details: `Sincronización de contactos para '${account.email}': +${merged.addedCount} nuevos, ${merged.totalCount} totales (${merged.priorityCount} de somoscmi/sipesv)`
            });

            res.json({
                success: true,
                contacts: merged.contacts,
                stats: {
                    ...scanResult.stats,
                    addedCount: merged.addedCount,
                    updatedCount: merged.updatedCount,
                    totalCount: merged.totalCount,
                    priorityCount: merged.priorityCount
                }
            });
        } catch (error) {
            sendApiError(res, error, 'Error al sincronizar contactos desde el buzón IMAP');
        }
    });

    // 13. Copiloto IA de Correo Corporativo (Gemini API: redactar, mejorar, resumir y sugerir respuestas)
    router.post('/email/ai/assist', emailAiLimiter, requireEmailOrExportAccess('view'), async (req, res) => {
        try {
            const body = req.body || {};
            const mode = String(body.mode || '').trim().toLowerCase();
            const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
            const perms = req.user?.permissions || {};

            if (mode === 'draft' || mode === 'improve') {
                const canDraft = isAdmin
                    || hasModulePermission(perms, 'email', 'create')
                    || ['summary2', 'insurance', 'movements', 'summary'].some((mod) => hasModulePermission(perms, mod, 'export'));
                if (!canDraft) {
                    return res.status(403).json({
                        error: 'No tienes permiso para redactar o mejorar correos con el Copiloto IA.'
                    });
                }
            }

            const aiSvc = await getEmailAiService();
            const result = await aiSvc.runEmailAiAssist({
                mode,
                prompt: body.prompt,
                tone: body.tone,
                subject: body.subject,
                body: body.body,
                from: body.from,
                to: body.to,
                userName: req.user?.username || ''
            });
            return res.json({ success: true, ...result });
        } catch (error) {
            if (error?.statusCode === 503 && error?.isClientSafe) {
                return res.status(503).json({ error: error.message });
            }
            return sendApiError(res, error, 'Error al procesar asistencia de IA para correo');
        }
    });
};
