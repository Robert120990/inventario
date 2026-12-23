import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { ImapFlow } from 'imapflow';
import PostalMime from 'postal-mime';
import nodemailer from 'nodemailer';

const GCM_PREFIX = 'gcm:';
const GCM_IV_LENGTH = 12;
const MAX_MESSAGE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_ATTACHMENT_PREVIEW_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_ATTACHMENTS_COUNT = 10;
export const MAX_TOTAL_ATTACHMENTS_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_INLINE_IMAGES_COUNT = 15;
export const MAX_HTML_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

const BLOCKED_EXTENSIONS = new Set([
    '.exe', '.bat', '.cmd', '.sh', '.ps1', '.js', '.mjs', '.cjs',
    '.msi', '.vbs', '.scr', '.com', '.pif', '.jar', '.hta'
]);

const ALLOWED_IMAP_FLAGS = new Set(['\\Seen', '\\Flagged']);
const EMAIL_REGEX = /^[^\s@<>(),;:"'[\]\\]+@[^\s@<>(),;:"'[\]\\]+\.[^\s@<>(),;:"'[\]\\]{2,}$/;

const getEncryptionKey = () => {
    const secret = process.env.EMAIL_ENCRYPTION_KEY || process.env.JWT_SECRET;
    if (!secret) {
        if (process.env.NODE_ENV === 'production') {
            const err = new Error('EMAIL_ENCRYPTION_KEY o JWT_SECRET no está configurado en producción.');
            err.statusCode = 500;
            throw err;
        }
        return crypto.createHash('sha256').update('inv-dev-local-mail-encryption-key-only').digest();
    }
    return crypto.createHash('sha256').update(String(secret)).digest();
};

/**
 * Cifra una contraseña con AES-256-GCM autenticado.
 * Formato: gcm:<ivHex>:<authTagHex>:<cipherHex>
 */
export function encryptPassword(plainText) {
    if (!plainText) return '';
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(GCM_IV_LENGTH);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${GCM_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Descifra una contraseña cifrada con AES-256-GCM o mantiene retrocompatibilidad con AES-256-CBC legacy.
 */
export function decryptPassword(stored) {
    if (!stored) return '';
    const raw = String(stored);
    const key = getEncryptionKey();

    if (raw.startsWith(GCM_PREFIX)) {
        const parts = raw.slice(GCM_PREFIX.length).split(':');
        if (parts.length !== 3) {
            throw new Error('Formato de contraseña cifrada inválido.');
        }
        const [ivHex, tagHex, cipherHex] = parts;
        const iv = Buffer.from(ivHex, 'hex');
        const authTag = Buffer.from(tagHex, 'hex');
        const encrypted = Buffer.from(cipherHex, 'hex');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(authTag);
        return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    }

    // Compatibilidad con formato legacy <ivHex>:<cipherHex> (AES-256-CBC)
    const parts = raw.split(':');
    if (parts.length >= 2 && /^[0-9a-fA-F]{32}$/.test(parts[0])) {
        try {
            const iv = Buffer.from(parts.shift(), 'hex');
            const encrypted = Buffer.from(parts.join(':'), 'hex');
            const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
            return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
        } catch {
            throw new Error('No se pudo descifrar la contraseña legacy guardada. Vuelve a guardarla en la configuración.');
        }
    }

    return raw;
}

/**
 * Elimina caracteres CR/LF y de control para evitar inyección de encabezados SMTP.
 */
export function sanitizeHeaderValue(value, maxLen = 255) {
    return String(value ?? '')
        .replace(/[\r\n\0]+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

/**
 * Sanitiza un nombre de archivo de adjunto (sin rutas ni caracteres de control).
 */
export function sanitizeAttachmentFilename(name) {
    const base = String(name || 'adjunto')
        .replace(/[/\\]+/g, '_')
        .replace(/[\r\n\0<>:"|?*]+/g, '_')
        .replace(/\.\.+/g, '.')
        .trim();
    return (base || 'adjunto').slice(0, 180);
}

const isPrivateOrReservedIpv4 = (ip) => {
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
};

const isPrivateOrReservedIpv6 = (ip) => {
    const lower = String(ip || '').toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('::ffff:')) {
        const mapped = lower.slice(7);
        if (net.isIPv4(mapped)) return isPrivateOrReservedIpv4(mapped);
    }
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // Unique local
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // Link-local
    if (lower.startsWith('ff')) return true; // Multicast
    return false;
};

const isPrivateIp = (ip) => {
    const ipType = net.isIP(ip);
    if (ipType === 4) return isPrivateOrReservedIpv4(ip);
    if (ipType === 6) return isPrivateOrReservedIpv6(ip);
    return true;
};

/**
 * Valida la sintaxis del host de correo y bloquea destinos internos/privados (anti-SSRF).
 */
export function validateMailHost(rawHost) {
    const host = String(rawHost ?? '').trim();
    if (!host) {
        return { valid: false, error: 'El servidor de correo (host) es obligatorio.' };
    }
    if (host.length > 253) {
        return { valid: false, error: 'El servidor de correo excede la longitud permitida.' };
    }
    if (/[\s\r\n\0/\\@?#'"]/.test(host) || /^[a-z]+:\/\//i.test(host)) {
        return { valid: false, error: 'El servidor de correo debe ser un nombre de dominio o IP válida sin esquemas ni rutas.' };
    }

    const allowPrivate = process.env.ALLOW_PRIVATE_MAIL_HOST === 'true';
    const lower = host.toLowerCase();

    if (!allowPrivate) {
        if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal')) {
            return { valid: false, error: 'No se permiten servidores de correo locales o internos.' };
        }
        if (net.isIP(host) !== 0 && isPrivateIp(host)) {
            return { valid: false, error: 'No se permiten direcciones IP privadas, loopback o reservadas para correo.' };
        }
    }

    if (net.isIP(host) === 0 && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)) {
        return { valid: false, error: 'Formato de servidor de correo inválido.' };
    }

    return { valid: true, host };
}

/**
 * Valida el host y resuelve DNS para bloquear DNS rebinding o registros que apunten a IPs internas.
 */
export async function resolveAndAssertSafeMailHost(rawHost, deps = {}) {
    const syntax = validateMailHost(rawHost);
    if (!syntax.valid) {
        const err = new Error(syntax.error);
        err.statusCode = 400;
        throw err;
    }

    const allowPrivate = process.env.ALLOW_PRIVATE_MAIL_HOST === 'true';
    if (allowPrivate || net.isIP(syntax.host) !== 0) {
        return syntax.host;
    }

    const lookupFn = deps.lookup || ((h, opts) => dns.promises.lookup(h, opts));
    let addresses = [];
    try {
        addresses = await lookupFn(syntax.host, { all: true });
    } catch {
        const err = new Error(`No se pudo resolver el servidor de correo "${syntax.host}".`);
        err.statusCode = 400;
        throw err;
    }

    if (!Array.isArray(addresses) || addresses.length === 0) {
        const err = new Error(`El servidor de correo "${syntax.host}" no tiene registros DNS válidos.`);
        err.statusCode = 400;
        throw err;
    }

    for (const entry of addresses) {
        if (isPrivateIp(entry.address)) {
            const err = new Error(`El servidor "${syntax.host}" resuelve a una dirección IP interna no permitida.`);
            err.statusCode = 400;
            throw err;
        }
    }

    return syntax.host;
}

export function validatePort(rawPort, fallback) {
    if (rawPort === undefined || rawPort === null || rawPort === '') return fallback;
    const n = Number.parseInt(String(rawPort), 10);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
        const err = new Error(`Puerto inválido (${rawPort}). Debe estar entre 1 y 65535.`);
        err.statusCode = 400;
        throw err;
    }
    return n;
}

export function isValidEmailAddress(email) {
    return typeof email === 'string' && email.length <= 254 && EMAIL_REGEX.test(email.trim());
}

/**
 * Parsea y valida una lista de correos (string separado por coma/punto y coma o array).
 */
export function parseEmailList(raw, { required = false, fieldLabel = 'destinatario' } = {}) {
    if (raw === undefined || raw === null || raw === '') {
        if (required) {
            return { valid: false, emails: [], error: `Debe indicar al menos un correo en "${fieldLabel}".` };
        }
        return { valid: true, emails: [] };
    }

    const parts = Array.isArray(raw)
        ? raw.flatMap((entry) => String(entry ?? '').split(/[,;]+/))
        : String(raw).split(/[,;]+/);

    const seen = new Set();
    const clean = [];
    for (const part of parts) {
        const addr = sanitizeHeaderValue(part, 254);
        if (!addr) continue;
        if (!isValidEmailAddress(addr)) {
            return { valid: false, emails: [], error: `Correo inválido en "${fieldLabel}": ${addr}` };
        }
        const key = addr.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            clean.push(addr);
        }
    }

    if (required && clean.length === 0) {
        return { valid: false, emails: [], error: `Debe indicar al menos un correo válido en "${fieldLabel}".` };
    }

    return { valid: true, emails: clean };
}

/**
 * Valida adjuntos recibidos en base64 (cantidad, extensiones peligrosas y tamaño total).
 */
export function validateAttachments(rawAttachments = []) {
    if (!rawAttachments) return { valid: true, attachments: [], totalBytes: 0, meta: [] };
    if (!Array.isArray(rawAttachments)) {
        return { valid: false, error: 'El formato de adjuntos es inválido.' };
    }
    if (rawAttachments.length > MAX_ATTACHMENTS_COUNT) {
        return { valid: false, error: `Máximo ${MAX_ATTACHMENTS_COUNT} archivos adjuntos por correo.` };
    }

    const normalized = [];
    const meta = [];
    let totalBytes = 0;

    for (const att of rawAttachments) {
        if (!att || typeof att !== 'object') {
            return { valid: false, error: 'Archivo adjunto inválido.' };
        }
        const safeName = sanitizeAttachmentFilename(att.filename);
        const dotIdx = safeName.lastIndexOf('.');
        const ext = dotIdx >= 0 ? safeName.slice(dotIdx).toLowerCase() : '';
        if (BLOCKED_EXTENSIONS.has(ext)) {
            return { valid: false, error: `Tipo de archivo no permitido por seguridad: ${safeName}` };
        }

        const rawB64 = String(att.contentBase64 || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
        if (!rawB64) {
            return { valid: false, error: `El adjunto "${safeName}" está vacío.` };
        }

        const buf = Buffer.from(rawB64, 'base64');
        if (buf.length === 0) {
            return { valid: false, error: `El adjunto "${safeName}" no contiene datos válidos.` };
        }
        totalBytes += buf.length;
        if (totalBytes > MAX_TOTAL_ATTACHMENTS_BYTES) {
            return { valid: false, error: 'El tamaño total de los adjuntos excede el límite máximo de 10 MB.' };
        }

        const contentType = sanitizeHeaderValue(att.contentType || 'application/octet-stream', 120);
        normalized.push({
            filename: safeName,
            content: buf,
            contentType
        });
        meta.push({
            filename: safeName,
            contentType,
            size: buf.length
        });
    }

    return { valid: true, attachments: normalized, totalBytes, meta };
}

const resolveAccountPassword = (config) => {
    if (config.decryptedPassword) return String(config.decryptedPassword);
    if (config.plainPassword) return String(config.plainPassword);
    return decryptPassword(config.password);
};

export function createImapClient(config, deps = {}) {
    const pass = resolveAccountPassword(config);
    const port = validatePort(config.imap_port, 993);
    const secure = config.imap_secure !== false && config.imap_secure !== 0 && config.imap_secure !== '0';
    const ClientClass = deps.ImapFlow || ImapFlow;

    return new ClientClass({
        host: String(config.imap_host || '').trim(),
        port,
        secure,
        auth: {
            user: String(config.email || '').trim(),
            pass
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 20000,
        logger: false
    });
}

export function createSmtpTransport(config, deps = {}) {
    const pass = resolveAccountPassword(config);
    const port = validatePort(config.smtp_port, 465);
    const secure = config.smtp_secure !== false && config.smtp_secure !== 0 && config.smtp_secure !== '0';
    const createTransport = deps.createTransport || nodemailer.createTransport;

    return createTransport({
        host: String(config.smtp_host || '').trim(),
        port,
        secure,
        auth: {
            user: String(config.email || '').trim(),
            pass
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 20000
    });
}

export async function testImapConnection(config, deps = {}) {
    let client;
    try {
        await resolveAndAssertSafeMailHost(config.imap_host, deps);
        client = createImapClient(config, deps);
        await client.connect();
        const list = await client.list();
        return {
            ok: true,
            mailboxes: (list || []).map((m) => m.path)
        };
    } catch (error) {
        return {
            ok: false,
            mailboxes: [],
            error: error?.message || 'No se pudo conectar al servidor IMAP.'
        };
    } finally {
        if (client) {
            try { await client.logout(); } catch { try { client.close?.(); } catch { /* noop */ } }
        }
    }
}

export async function testSmtpConnection(config, deps = {}) {
    let transporter;
    try {
        await resolveAndAssertSafeMailHost(config.smtp_host, deps);
        transporter = createSmtpTransport(config, deps);
        await transporter.verify();
        return { ok: true };
    } catch (error) {
        return {
            ok: false,
            error: error?.message || 'No se pudo conectar al servidor SMTP.'
        };
    } finally {
        if (transporter && typeof transporter.close === 'function') {
            try { transporter.close(); } catch { /* noop */ }
        }
    }
}

export async function testEmailConnections(config, deps = {}) {
    const [imap, smtp] = await Promise.all([
        testImapConnection(config, deps),
        testSmtpConnection(config, deps)
    ]);
    return {
        success: Boolean(imap.ok && smtp.ok),
        imap,
        smtp
    };
}

export async function fetchMailboxes(config, deps = {}) {
    await resolveAndAssertSafeMailHost(config.imap_host, deps);
    const client = createImapClient(config, deps);
    try {
        await client.connect();
        const list = await client.list({ statusQuery: { messages: true, unseen: true } });
        return (list || []).map((m) => ({
            path: m.path,
            name: m.name,
            specialUse: m.specialUse || null,
            total: Number(m.status?.messages || 0),
            unseen: Number(m.status?.unseen || 0)
        }));
    } finally {
        try { await client.logout(); } catch { try { client.close?.(); } catch { /* noop */ } }
    }
}

const bodyStructureHasAttachment = (node) => {
    if (!node || typeof node !== 'object') return false;
    if (String(node.disposition || '').toLowerCase() === 'attachment') return true;
    if (Array.isArray(node.childNodes)) {
        return node.childNodes.some(bodyStructureHasAttachment);
    }
    return false;
};

export async function fetchFolderMessages(config, folder = 'INBOX', limit = 25, deps = {}) {
    await resolveAndAssertSafeMailHost(config.imap_host, deps);
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 25, 1), 50);
    const client = createImapClient(config, deps);
    try {
        await client.connect();
        const lock = await client.getMailboxLock(String(folder || 'INBOX'));
        const messages = [];
        try {
            const totalMessages = Number(client.mailbox?.exists || 0);
            if (totalMessages > 0) {
                const startSeq = Math.max(1, totalMessages - safeLimit + 1);
                const seqRange = `${startSeq}:${totalMessages}`;

                for await (const msg of client.fetch(seqRange, {
                    uid: true,
                    envelope: true,
                    flags: true,
                    bodyStructure: true,
                    size: true
                })) {
                    const fromArr = msg.envelope?.from || [];
                    const fromName = fromArr[0]?.name || fromArr[0]?.address || 'Desconocido';
                    const fromAddress = fromArr[0]?.address || '';

                    messages.push({
                        uid: msg.uid,
                        seq: msg.seq,
                        subject: msg.envelope?.subject || '(Sin asunto)',
                        from: { name: fromName, address: fromAddress },
                        to: (msg.envelope?.to || []).map((t) => ({ name: t.name || t.address, address: t.address })),
                        date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : new Date().toISOString(),
                        isSeen: msg.flags ? msg.flags.has('\\Seen') : false,
                        isFlagged: msg.flags ? msg.flags.has('\\Flagged') : false,
                        isAnswered: msg.flags ? msg.flags.has('\\Answered') : false,
                        hasAttachments: bodyStructureHasAttachment(msg.bodyStructure),
                        size: Number(msg.size || 0)
                    });
                }
            }
        } finally {
            lock.release();
        }
        return messages.reverse();
    } finally {
        try { await client.logout(); } catch { try { client.close?.(); } catch { /* noop */ } }
    }
}

export async function parseRfc822Message(rawBuffer) {
    const parsed = await PostalMime.parse(rawBuffer);
    const attachments = (parsed.attachments || []).map((att) => {
        const attBuf = Buffer.isBuffer(att.content)
            ? att.content
            : (att.content instanceof ArrayBuffer
                ? Buffer.from(att.content)
                : (ArrayBuffer.isView(att.content)
                    ? Buffer.from(att.content.buffer, att.content.byteOffset, att.content.byteLength)
                    : Buffer.from(String(att.content || ''), 'utf8')));
        return {
            filename: sanitizeAttachmentFilename(att.filename || 'adjunto'),
            contentType: att.mimeType || 'application/octet-stream',
            size: attBuf.length,
            contentId: att.contentId || null,
            contentBase64: attBuf.length < MAX_ATTACHMENT_PREVIEW_BYTES ? attBuf.toString('base64') : null
        };
    });

    return {
        subject: parsed.subject || '(Sin asunto)',
        from: parsed.from
            ? [{ name: parsed.from.name || parsed.from.address || 'Desconocido', address: parsed.from.address || '' }]
            : [{ name: 'Desconocido', address: '' }],
        to: (parsed.to || []).map((a) => ({ name: a.name || a.address || '', address: a.address || '' })),
        cc: (parsed.cc || []).map((a) => ({ name: a.name || a.address || '', address: a.address || '' })),
        date: parsed.date ? new Date(parsed.date).toISOString() : new Date().toISOString(),
        text: parsed.text || '',
        html: parsed.html || '',
        attachments
    };
}

export async function getMessageDetails(config, folder = 'INBOX', uid, deps = {}) {
    await resolveAndAssertSafeMailHost(config.imap_host, deps);
    const cleanUid = Number.parseInt(String(uid), 10);
    if (!Number.isInteger(cleanUid) || cleanUid <= 0) {
        const err = new Error('UID de mensaje inválido.');
        err.statusCode = 400;
        throw err;
    }

    const client = createImapClient(config, deps);
    try {
        await client.connect();
        const lock = await client.getMailboxLock(String(folder || 'INBOX'));
        let parsedEmail = null;
        try {
            const download = await client.download(String(cleanUid), null, { uid: true });
            if (download?.content) {
                const chunks = [];
                let totalBytes = 0;
                for await (const chunk of download.content) {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    totalBytes += buf.length;
                    if (totalBytes > MAX_MESSAGE_BYTES) {
                        const err = new Error('El mensaje excede el tamaño máximo permitido de 25 MB.');
                        err.statusCode = 413;
                        throw err;
                    }
                    chunks.push(buf);
                }

                const parsed = await parseRfc822Message(Buffer.concat(chunks));
                await client.messageFlagsAdd(String(cleanUid), ['\\Seen'], { uid: true }).catch(() => {});
                parsedEmail = {
                    uid: cleanUid,
                    ...parsed
                };
            }
        } finally {
            lock.release();
        }
        return parsedEmail;
    } finally {
        try { await client.logout(); } catch { try { client.close?.(); } catch { /* noop */ } }
    }
}

export async function toggleMessageFlag(config, folder = 'INBOX', uid, flag = '\\Seen', add = true, deps = {}) {
    if (!ALLOWED_IMAP_FLAGS.has(flag)) {
        const err = new Error(`Bandera IMAP no permitida: ${flag}`);
        err.statusCode = 400;
        throw err;
    }
    const cleanUid = Number.parseInt(String(uid), 10);
    if (!Number.isInteger(cleanUid) || cleanUid <= 0) {
        const err = new Error('UID de mensaje inválido.');
        err.statusCode = 400;
        throw err;
    }

    await resolveAndAssertSafeMailHost(config.imap_host, deps);
    const client = createImapClient(config, deps);
    try {
        await client.connect();
        const lock = await client.getMailboxLock(String(folder || 'INBOX'));
        try {
            if (add) {
                await client.messageFlagsAdd(String(cleanUid), [flag], { uid: true });
            } else {
                await client.messageFlagsRemove(String(cleanUid), [flag], { uid: true });
            }
        } finally {
            lock.release();
        }
        return { success: true };
    } finally {
        try { await client.logout(); } catch { try { client.close?.(); } catch { /* noop */ } }
    }
}

export async function deleteMessage(config, folder = 'INBOX', uid, deps = {}) {
    const cleanUid = Number.parseInt(String(uid), 10);
    if (!Number.isInteger(cleanUid) || cleanUid <= 0) {
        const err = new Error('UID de mensaje inválido.');
        err.statusCode = 400;
        throw err;
    }

    await resolveAndAssertSafeMailHost(config.imap_host, deps);
    const client = createImapClient(config, deps);
    try {
        await client.connect();
        const sourceFolder = String(folder || 'INBOX');
        let trashPath = null;
        try {
            const list = await client.list();
            const trashBox = (list || []).find(
                (m) => m.specialUse === '\\Trash' || /^(inbox\.)?trash$/i.test(m.path) || /papelera|eliminados/i.test(m.name)
            );
            if (trashBox && trashBox.path !== sourceFolder) {
                trashPath = trashBox.path;
            }
        } catch {
            trashPath = null;
        }

        const lock = await client.getMailboxLock(sourceFolder);
        try {
            if (trashPath && typeof client.messageMove === 'function') {
                await client.messageMove(String(cleanUid), trashPath, { uid: true });
            } else {
                await client.messageFlagsAdd(String(cleanUid), ['\\Deleted'], { uid: true });
                await client.messageDelete(String(cleanUid), { uid: true }).catch(() => {});
            }
        } finally {
            lock.release();
        }
        return { success: true, movedToTrash: Boolean(trashPath) };
    } finally {
        try { await client.logout(); } catch { try { client.close?.(); } catch { /* noop */ } }
    }
}

const tryAppendToSentFolder = async (config, rawMimeBuffer, deps = {}) => {
    if (!config.imap_host || !rawMimeBuffer) return false;
    let client;
    try {
        await resolveAndAssertSafeMailHost(config.imap_host, deps);
        client = createImapClient(config, deps);
        await client.connect();
        const list = await client.list();
        const sentBox = (list || []).find(
            (m) => m.specialUse === '\\Sent' || /^(inbox\.)?(sent|sent items|enviados)$/i.test(m.path)
        );
        if (!sentBox) return false;
        await client.append(sentBox.path, rawMimeBuffer, ['\\Seen']);
        return true;
    } catch {
        return false;
    } finally {
        if (client) {
            try { await client.logout(); } catch { try { client.close?.(); } catch { /* noop */ } }
        }
    }
};

/**
 * Convierte HTML de correo saliente a texto plano legible como alternativa text/plain.
 */
export function stripHtmlToText(html) {
    let out = String(html ?? '');
    if (!out) return '';
    out = out
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style|xml)[\s\S]*?<\/\1>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(th|td)>/gi, '\t')
        .replace(/<\/tr>/gi, '\n')
        .replace(/<\/(p|div|h[1-6]|li|blockquote|table)>/gi, '\n')
        .replace(/<li[^>]*>/gi, '- ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&amp;/gi, '&')
        .replace(/\t+\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n');
    return out.trim();
}

/**
 * Sanitiza HTML saliente preservando tablas, formato y estilos inline seguros.
 */
export function sanitizeOutgoingEmailHtml(rawHtml) {
    if (!rawHtml) return '';
    let clean = String(rawHtml);

    // Eliminar etiquetas peligrosas con su contenido completo
    clean = clean.replace(/<(script|style|iframe|object|embed|form|xml|noembed|noscript)\b[\s\S]*?<\/\1>/gi, '');
    // Eliminar etiquetas peligrosas auto-cerradas o huérfanas
    clean = clean.replace(/<\/?(script|style|iframe|object|embed|form|input|button|textarea|select|meta|link|base|xml)\b[^>]*>/gi, '');
    // Eliminar controladores de eventos inline (on*="...", on*='...', on*=...)
    clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    // Neutralizar esquemas peligrosos en href y src (javascript:, vbscript:, data:text/html)
    clean = clean.replace(/\s+(href|src)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (match, attr, _raw, dVal, sVal, uVal) => {
        const val = String(dVal ?? sVal ?? uVal ?? '').trim();
        const lower = Array.from(val)
            .filter((ch) => ch.charCodeAt(0) > 31 && ch !== ' ' && ch !== '\t')
            .join('')
            .toLowerCase();
        if (lower.startsWith('javascript:') || lower.startsWith('vbscript:') || lower.startsWith('data:text/html')) {
            return '';
        }
        return match;
    });
    // Neutralizar expresiones CSS peligrosas en style
    clean = clean.replace(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/gi, (match, _raw, dVal, sVal) => {
        const val = String(dVal ?? sVal ?? '');
        if (/expression\s*\(|javascript:|vbscript:/i.test(val)) {
            return '';
        }
        return match;
    });

    return clean.trim();
}

/**
 * Extrae imágenes data:image/*;base64,... del HTML saliente y las convierte a adjuntos inline CID (RFC-2392).
 */
export function extractInlineDataImages(rawHtml, { existingBytes = 0, maxTotalBytes = MAX_TOTAL_ATTACHMENTS_BYTES } = {}) {
    const source = String(rawHtml ?? '');
    if (!source || !source.includes('data:image/')) {
        return { html: source, inlineAttachments: [], inlineBytes: 0 };
    }

    const inlineAttachments = [];
    let inlineBytes = 0;
    const dataImgRegex = /\bsrc\s*=\s*(?:"data:image\/(png|jpeg|jpg|gif|webp);base64,([^"]+)"|'data:image\/(png|jpeg|jpg|gif|webp);base64,([^']+)')/gi;

    const html = source.replace(dataImgRegex, (_full, dType, dB64, sType, sB64) => {
        const rawType = String(dType || sType || 'png').toLowerCase();
        const normType = rawType === 'jpg' ? 'jpeg' : rawType;
        const ext = normType === 'jpeg' ? 'jpg' : normType;
        const b64 = String(dB64 || sB64 || '').replace(/\s+/g, '');

        if (inlineAttachments.length >= MAX_INLINE_IMAGES_COUNT) {
            const err = new Error(`Máximo ${MAX_INLINE_IMAGES_COUNT} imágenes incrustadas por correo.`);
            err.statusCode = 400;
            throw err;
        }
        if (!b64) {
            const err = new Error('Imagen incrustada vacía o inválida.');
            err.statusCode = 400;
            throw err;
        }

        const buf = Buffer.from(b64, 'base64');
        if (buf.length === 0) {
            const err = new Error('No se pudo decodificar una imagen incrustada.');
            err.statusCode = 400;
            throw err;
        }

        inlineBytes += buf.length;
        if (Number(existingBytes || 0) + inlineBytes > maxTotalBytes) {
            const err = new Error('El tamaño combinado de adjuntos e imágenes incrustadas excede el límite de 10 MB.');
            err.statusCode = 400;
            throw err;
        }

        const idx = inlineAttachments.length + 1;
        const shortId = crypto.randomUUID().slice(0, 8);
        const cid = `inline-${idx}-${shortId}@inventario.local`;
        inlineAttachments.push({
            filename: `imagen-${idx}.${ext}`,
            content: buf,
            contentType: `image/${normType}`,
            cid,
            contentDisposition: 'inline'
        });

        return `src="cid:${cid}"`;
    });

    return { html, inlineAttachments, inlineBytes };
}

export async function sendEmail(config, payload = {}, deps = {}) {
    const toCheck = parseEmailList(payload.to, { required: true, fieldLabel: 'Para' });
    if (!toCheck.valid) {
        const err = new Error(toCheck.error);
        err.statusCode = 400;
        throw err;
    }
    const ccCheck = parseEmailList(payload.cc, { required: false, fieldLabel: 'CC' });
    if (!ccCheck.valid) {
        const err = new Error(ccCheck.error);
        err.statusCode = 400;
        throw err;
    }
    const bccCheck = parseEmailList(payload.bcc, { required: false, fieldLabel: 'CCO' });
    if (!bccCheck.valid) {
        const err = new Error(bccCheck.error);
        err.statusCode = 400;
        throw err;
    }

    const attCheck = validateAttachments(payload.attachments || []);
    if (!attCheck.valid) {
        const err = new Error(attCheck.error);
        err.statusCode = 400;
        throw err;
    }

    const subject = sanitizeHeaderValue(payload.subject, 255);
    if (!subject) {
        const err = new Error('El asunto del correo es obligatorio.');
        err.statusCode = 400;
        throw err;
    }

    let cleanHtml;
    let inlineAttachments = [];
    if (payload.html) {
        const extracted = extractInlineDataImages(String(payload.html), {
            existingBytes: attCheck.totalBytes,
            maxTotalBytes: MAX_TOTAL_ATTACHMENTS_BYTES
        });
        inlineAttachments = extracted.inlineAttachments;
        cleanHtml = sanitizeOutgoingEmailHtml(extracted.html);
        if (Buffer.byteLength(cleanHtml, 'utf8') > MAX_HTML_BODY_BYTES) {
            const err = new Error('El contenido HTML del correo excede el límite máximo de 2 MB.');
            err.statusCode = 400;
            throw err;
        }
    }

    await resolveAndAssertSafeMailHost(config.smtp_host, deps);

    const cleanDisplayName = sanitizeHeaderValue(config.display_name || '', 120);
    const cleanFromEmail = sanitizeHeaderValue(config.email || '', 254);
    const fromHeader = cleanDisplayName
        ? `"${cleanDisplayName.replace(/"/g, '')}" <${cleanFromEmail}>`
        : cleanFromEmail;

    const textBody = String(payload.text || '') || stripHtmlToText(cleanHtml || '');

    const mailOptions = {
        from: fromHeader,
        to: toCheck.emails,
        ...(ccCheck.emails.length > 0 ? { cc: ccCheck.emails } : {}),
        ...(bccCheck.emails.length > 0 ? { bcc: bccCheck.emails } : {}),
        subject,
        text: textBody,
        ...(cleanHtml ? { html: cleanHtml } : {}),
        attachments: [...attCheck.attachments, ...inlineAttachments]
    };

    const transporter = createSmtpTransport(config, deps);
    let info;
    try {
        info = await transporter.sendMail(mailOptions);
    } finally {
        if (typeof transporter.close === 'function') {
            try { transporter.close(); } catch { /* noop */ }
        }
    }

    // Best-effort: guardar copia en carpeta Sent vía IMAP si hay host configurado
    let savedToSent = false;
    if (payload.saveToSent !== false && config.imap_host && !deps.skipSentAppend) {
        try {
            const MailComposer = (await import('nodemailer/lib/mail-composer/index.js')).default;
            if (MailComposer) {
                const rawMime = await new MailComposer(mailOptions).compile().build();
                savedToSent = await tryAppendToSentFolder(config, rawMime, deps);
            }
        } catch {
            savedToSent = false;
        }
    }

    return {
        success: true,
        messageId: info?.messageId || null,
        accepted: info?.accepted || [],
        rejected: info?.rejected || [],
        savedToSent,
        to: toCheck.emails,
        cc: ccCheck.emails,
        subject,
        attachmentsMeta: attCheck.meta,
        inlineImagesCount: inlineAttachments.length
    };
}
