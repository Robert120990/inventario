import { randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import pool from '../db.js';
import { hasModulePermission } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permissions.js';
import {
    logSystemEvent,
    safeJsonParse,
    sendApiError
} from '../utils/helpers.js';

const getEmailService = async () => import('../services/emailService.js');

const emailTestLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    message: { error: 'Demasiadas pruebas de conexión de correo. Intenta nuevamente en unos minutos.' },
    standardHeaders: true,
    legacyHeaders: false
});

const emailSendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: { error: 'Límite temporal de envíos de correo alcanzado. Intenta nuevamente en unos minutos.' },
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
        : hasModulePermission(perms, 'email', 'view');

    if (hasEmailAccess) {
        return next();
    }

    if (mode === 'send') {
        const entityType = String(req.body?.entityType || '').trim();
        const mappedModule = ENTITY_MODULE_MAP[entityType];
        if (mappedModule && hasModulePermission(perms, mappedModule, 'export')) {
            return next();
        }
        return res.status(403).json({
            error: 'Acceso denegado. Se requiere permiso de envío de correo o exportación del módulo correspondiente.'
        });
    }

    // Para configuración e historial propio, también permitir a operadores con export en cortes/movimientos
    const canExportAnyDoc = ['summary2', 'insurance', 'movements', 'summary']
        .some((mod) => hasModulePermission(perms, mod, 'export'));
    if (canExportAnyDoc) {
        return next();
    }

    return res.status(403).json({
        error: 'Acceso denegado. No tienes permisos para usar el módulo de correo.'
    });
};

const loadUserEmailAccount = async (userId) => {
    const [rows] = await pool.query(
        'SELECT * FROM user_email_accounts WHERE userId = ? ORDER BY updated_at DESC LIMIT 1',
        [userId]
    );
    return rows && rows.length > 0 ? rows[0] : null;
};

const toPublicAccountDto = (row) => {
    if (!row) {
        return {
            isConfigured: false,
            email: '',
            display_name: '',
            imap_host: 'box5644.bluehost.com',
            imap_port: 993,
            imap_secure: true,
            smtp_host: 'box5644.bluehost.com',
            smtp_port: 465,
            smtp_secure: true,
            default_to: '',
            default_cc: '',
            signature: '',
            hasPassword: false
        };
    }

    return {
        isConfigured: Boolean(row.email && row.password),
        id: row.id,
        email: row.email || '',
        display_name: row.display_name || '',
        imap_host: row.imap_host || 'box5644.bluehost.com',
        imap_port: Number(row.imap_port || 993),
        imap_secure: row.imap_secure !== 0 && row.imap_secure !== false,
        smtp_host: row.smtp_host || 'box5644.bluehost.com',
        smtp_port: Number(row.smtp_port || 465),
        smtp_secure: row.smtp_secure !== 0 && row.smtp_secure !== false,
        default_to: row.default_to || '',
        default_cc: row.default_cc || '',
        signature: row.signature || '',
        hasPassword: Boolean(row.password),
        updated_at: row.updated_at || null
    };
};

export const registerEmailRoutes = (router) => {
    // 1. Obtener configuración de correo del usuario autenticado (sin IDOR ni exposición de contraseña)
    router.get('/email/config', requireEmailOrExportAccess('view'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            res.json(toPublicAccountDto(account));
        } catch (error) {
            sendApiError(res, error, 'Error al consultar configuración de correo');
        }
    });

    // 2. Guardar o actualizar configuración IMAP/SMTP del usuario autenticado
    router.post('/email/config', requireEmailOrExportAccess('view'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id;

        try {
            const svc = await getEmailService();
            const body = req.body || {};
            const email = String(body.email || '').trim();
            if (!svc.isValidEmailAddress(email)) {
                return res.status(400).json({ error: 'Ingresa una dirección de correo electrónico válida.' });
            }

            const imapHostCheck = svc.validateMailHost(body.imap_host);
            if (!imapHostCheck.valid) {
                return res.status(400).json({ error: `IMAP: ${imapHostCheck.error}` });
            }
            const smtpHostCheck = svc.validateMailHost(body.smtp_host);
            if (!smtpHostCheck.valid) {
                return res.status(400).json({ error: `SMTP: ${smtpHostCheck.error}` });
            }

            const imapPort = svc.validatePort(body.imap_port, 993);
            const smtpPort = svc.validatePort(body.smtp_port, 465);
            const imapSecure = body.imap_secure === false || body.imap_secure === 0 || body.imap_secure === '0' ? 0 : 1;
            const smtpSecure = body.smtp_secure === false || body.smtp_secure === 0 || body.smtp_secure === '0' ? 0 : 1;

            const displayName = svc.sanitizeHeaderValue(body.display_name || '', 150);
            const defaultToCheck = svc.parseEmailList(body.default_to, { required: false, fieldLabel: 'Destinatarios por defecto' });
            if (!defaultToCheck.valid) {
                return res.status(400).json({ error: defaultToCheck.error });
            }
            const defaultCcCheck = svc.parseEmailList(body.default_cc, { required: false, fieldLabel: 'CC por defecto' });
            if (!defaultCcCheck.valid) {
                return res.status(400).json({ error: defaultCcCheck.error });
            }

            const defaultTo = defaultToCheck.emails.join(', ').slice(0, 500);
            const defaultCc = defaultCcCheck.emails.join(', ').slice(0, 500);
            const signature = String(body.signature || '').slice(0, 2000);

            const existing = await loadUserEmailAccount(actorId);
            const rawPassword = body.password !== undefined && body.password !== null ? String(body.password) : '';

            if (!rawPassword && !existing?.password) {
                return res.status(400).json({ error: 'La contraseña o contraseña de aplicación es obligatoria.' });
            }

            const passwordToStore = rawPassword
                ? svc.encryptPassword(rawPassword)
                : existing.password;

            if (existing) {
                await pool.query(
                    `UPDATE user_email_accounts
                     SET email = ?, display_name = ?, password = ?,
                         imap_host = ?, imap_port = ?, imap_secure = ?,
                         smtp_host = ?, smtp_port = ?, smtp_secure = ?,
                         default_to = ?, default_cc = ?, signature = ?
                     WHERE id = ? AND userId = ?`,
                    [
                        email, displayName || null, passwordToStore,
                        imapHostCheck.host, imapPort, imapSecure,
                        smtpHostCheck.host, smtpPort, smtpSecure,
                        defaultTo || null, defaultCc || null, signature || null,
                        existing.id, actorId
                    ]
                );
            } else {
                const id = randomUUID();
                await pool.query(
                    `INSERT INTO user_email_accounts
                     (id, userId, email, display_name, password, imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, default_to, default_cc, signature)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        id, actorId, email, displayName || null, passwordToStore,
                        imapHostCheck.host, imapPort, imapSecure,
                        smtpHostCheck.host, smtpPort, smtpSecure,
                        defaultTo || null, defaultCc || null, signature || null
                    ]
                );
            }

            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'CONFIGURE_EMAIL',
                module: 'email',
                details: `Configuración IMAP/SMTP actualizada para '${email}' (${imapHostCheck.host}:${imapPort} / ${smtpHostCheck.host}:${smtpPort})`
            });

            const saved = await loadUserEmailAccount(actorId);
            res.json({ success: true, config: toPublicAccountDto(saved) });
        } catch (error) {
            sendApiError(res, error, 'Error al guardar configuración de correo');
        }
    });

    // 3. Desconectar / eliminar configuración de correo del usuario autenticado
    router.delete('/email/config', requireEmailOrExportAccess('view'), async (req, res) => {
        const actor = req.user?.username || 'Sistema';
        const actorId = req.user?.id;
        try {
            await pool.query('DELETE FROM user_email_accounts WHERE userId = ?', [actorId]);
            await logSystemEvent({
                userId: actorId,
                username: actor,
                action: 'DELETE_EMAIL_CONFIG',
                module: 'email',
                details: 'Cuenta de correo IMAP/SMTP desconectada por el usuario.'
            });
            res.json({ success: true });
        } catch (error) {
            sendApiError(res, error, 'Error al desconectar cuenta de correo');
        }
    });

    // 4. Probar conexión IMAP y SMTP en paralelo
    router.post('/email/test', emailTestLimiter, requireEmailOrExportAccess('view'), async (req, res) => {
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

            const testConfig = {
                email,
                plainPassword: rawPassword || undefined,
                password: rawPassword ? undefined : existing.password,
                imap_host: imapCheck.host,
                imap_port: svc.validatePort(body.imap_port ?? existing?.imap_port, 993),
                imap_secure: body.imap_secure !== undefined ? body.imap_secure : existing?.imap_secure,
                smtp_host: smtpCheck.host,
                smtp_port: svc.validatePort(body.smtp_port ?? existing?.smtp_port, 465),
                smtp_secure: body.smtp_secure !== undefined ? body.smtp_secure : existing?.smtp_secure
            };

            const result = await svc.testEmailConnections(testConfig);
            res.json(result);
        } catch (error) {
            sendApiError(res, error, 'Error al probar conexión IMAP/SMTP');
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

    // 6. Listar mensajes de una carpeta IMAP
    router.get('/email/messages', requirePermission('email', 'view'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const folder = String(req.query.folder || 'INBOX').trim() || 'INBOX';
            const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 25, 1), 50);
            const svc = await getEmailService();
            const messages = await svc.fetchFolderMessages(account, folder, limit);
            res.json({ folder, messages });
        } catch (error) {
            sendApiError(res, error, 'Error al leer mensajes IMAP');
        }
    });

    // 7. Leer detalle de un mensaje IMAP
    router.get('/email/messages/:uid', requirePermission('email', 'view'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const folder = String(req.query.folder || 'INBOX').trim() || 'INBOX';
            const svc = await getEmailService();
            const message = await svc.getMessageDetails(account, folder, req.params.uid);
            if (!message) {
                return res.status(404).json({ error: 'Mensaje no encontrado.' });
            }
            res.json({ message });
        } catch (error) {
            sendApiError(res, error, 'Error al descargar contenido del mensaje');
        }
    });

    // 8. Actualizar banderas IMAP (\Seen / \Flagged)
    router.put('/email/messages/:uid/flags', requirePermission('email', 'edit'), async (req, res) => {
        try {
            const account = await loadUserEmailAccount(req.user.id);
            if (!account) {
                return res.status(400).json({ error: 'No tienes una cuenta de correo IMAP/SMTP configurada.' });
            }
            const folder = String(req.body?.folder || 'INBOX').trim() || 'INBOX';
            const flag = String(req.body?.flag || '\\Seen');
            const add = req.body?.add !== false;
            const svc = await getEmailService();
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
            const folder = String(req.query.folder || 'INBOX').trim() || 'INBOX';
            const svc = await getEmailService();
            const result = await svc.deleteMessage(account, folder, req.params.uid);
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
            account = await loadUserEmailAccount(actorId);
            if (!account) {
                return res.status(400).json({
                    error: 'Primero debes configurar tu cuenta de correo IMAP/SMTP para enviar correos.',
                    code: 'EMAIL_NOT_CONFIGURED'
                });
            }

            const svc = await getEmailService();
            const result = await svc.sendEmail(account, {
                to: body.to,
                cc: body.cc,
                bcc: body.bcc,
                subject: body.subject,
                text: body.text,
                html: body.html,
                attachments: body.attachments || [],
                saveToSent: body.saveToSent !== false
            });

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
                attachmentsCount: (result.attachmentsMeta || []).length
            });
        } catch (error) {
            // Registrar intento fallido en historial sin exponer credenciales
            if (account) {
                try {
                    const historyId = randomUUID();
                    const toStr = Array.isArray(body.to) ? body.to.join(', ') : String(body.to || '');
                    const ccStr = Array.isArray(body.cc) ? body.cc.join(', ') : String(body.cc || '');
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
                            String(body.subject || '(Sin asunto)').slice(0, 255),
                            entityType,
                            entityId,
                            JSON.stringify((Array.isArray(body.attachments) ? body.attachments : []).map((a) => ({
                                filename: String(a?.filename || 'adjunto').slice(0, 180),
                                contentType: String(a?.contentType || 'application/octet-stream').slice(0, 120)
                            }))),
                            safeErr
                        ]
                    );
                } catch {
                    // noop
                }
            }
            sendApiError(res, error, 'Error al enviar correo por SMTP');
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
};
