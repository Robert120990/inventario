import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';
import pool, { MIGRATIONS } from '../../server/db.js';
import app from '../../api/index.js';
import {
    encryptPassword,
    decryptPassword,
    sanitizeHeaderValue,
    parseEmailList,
    validateMailHost,
    resolveAndAssertSafeMailHost,
    validateAttachments,
    parseRfc822Message,
    fetchFolderMessages,
    getMessageAttachment,
    resolveAttachmentMimeType,
    sendEmail,
    extractInlineDataImages,
    sanitizeOutgoingEmailHtml,
    normalizeEmailGlobalSettings,
    isPriorityContactDomain,
    shouldIgnoreHarvestedContact,
    inferContactCategory,
    formatFallbackContactName,
    mergeHarvestedContacts,
    syncContactsFromMailbox,
    normalizeUserEmailPreferences,
    checkNewInboxMessages,
    MAX_ATTACHMENTS_COUNT,
    MAX_TOTAL_ATTACHMENTS_BYTES
} from '../../server/services/emailService.js';
import {
    getDesktopNotificationsEnabled,
    setDesktopNotificationsEnabled,
    buildIncomingEmailNotificationPayload,
    buildFailedEmailNotificationPayload,
    loadEmailPushState,
    saveEmailPushState,
    showSystemPushNotification,
    notifyEmailSendFailed,
    updateUnreadDesktopBadge
} from '../../src/utils/emailPushNotifications.js';
import {
    ALLOWED_MODES,
    DEFAULT_GEMINI_MODELS,
    sanitizeGeminiApiKey,
    resolveGeminiModels,
    parseGeminiRetryDelayMs,
    generateWithGeminiFallback,
    runEmailAiAssist
} from '../../server/services/emailAiService.js';
import {
    DOCUMENT_TEMPLATE_DEFS,
    renderEmailTemplate,
    renderHtmlEmailTemplate,
    hasUnresolvedTemplateVariables,
    extractUnresolvedTemplateVariables,
    resolveDocumentEmailDefaults,
    mergeRecipientEmail,
    splitRecipientTokens,
    isOutgoingMailbox,
    formatEmailParty,
    formatMessageListSummary,
    resolveReplyRecipients,
    sortContactsByPriority,
    getEmailAvatarMeta,
    formatRelativeEmailDate,
    sortEmailMessages,
    getQuickMailboxTabs,
    saveEmailDraftDetailed,
    loadEmailDraft,
    clearEmailDraft
} from '../../src/utils/emailSettingsUtils.js';
import {
    plainTextToHtml,
    htmlToPlainText,
    tsvTextToHtmlTable,
    buildEditableTableHtml,
    normalizeEmailTableHtml,
    buildSummaryTableHtml,
    convertLegacyFontTagsToSpans,
    wrapEmailHtmlDocument,
    EMAIL_FONT_SIZES,
    EMAIL_FONT_FAMILIES,
    validateClientFile,
    estimateInlineDataImagesBytes,
    MAX_EMAIL_ATTACHMENTS,
    MAX_EMAIL_TOTAL_BYTES
} from '../../src/utils/emailHtmlUtils.js';
import {
    formatCutEmailSubject,
    formatInsuranceCutEmailSubject,
    formatSingleMovementEmailSubject,
    formatMovementsListEmailSubject,
    formatUploadedFilesEmailSubject,
    buildDynamicComposeSubject,
    buildDailyCutEmailTables,
    buildDailyCutTemplateVariables,
    generateDailyCutAttachmentFile,
    buildInsuranceCutEmailTables,
    buildInsuranceCutTemplateVariables,
    generateInsuranceCutAttachmentFile,
    buildSingleMovementEmailTable,
    buildSingleMovementTemplateVariables,
    generateSingleMovementAttachmentFile,
    buildMovementsListEmailTable,
    buildMovementsListTemplateVariables,
    generateMovementsListAttachmentFile,
    buildSummaryEmailData,
    buildSummaryTemplateVariables
} from '../../src/utils/emailSystemDataBuilders.js';
import {
    detectPreviewKind,
    base64ToUint8Array,
    parseDocxBytesToHtml,
    parseLegacyDocBytes,
    parseSpreadsheetPreview,
    parseZipDirectoryPreview
} from '../../src/utils/attachmentPreviewUtils.js';
import { downloadCSV } from '../../src/utils/exportManager.js';
import { exportSummary2Word } from '../../src/utils/summary2Exporters.js';
import { downloadMovementNoteWord } from '../../src/utils/movementNotePrinter.js';

const getRouteLayer = (routePath, method) => {
    const routerStack = app._router.stack
        .find((layer) => layer.route?.path === '/api' || layer.name === 'router')
        ?.handle?.stack || [];
    const layer = routerStack.find((l) => l.route?.path === routePath && l.route?.methods?.[method]);
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${routePath} debe existir`);
    return layer;
};

const createMockRes = () => {
    const state = { status: 200, body: null };
    return {
        state,
        status(code) { state.status = code; return this; },
        json(data) { state.body = data; return this; }
    };
};

describe('Módulo de Correo Corporativo IMAP/SMTP', () => {
    it('encryptPassword / decryptPassword usa AES-256-GCM con IV único y soporta AES-256-CBC legacy', () => {
        const plain = 'Sup3r!Secret#MailPass2026';
        const enc1 = encryptPassword(plain);
        const enc2 = encryptPassword(plain);

        assert.ok(enc1.startsWith('gcm:'));
        assert.ok(enc2.startsWith('gcm:'));
        assert.notEqual(enc1, enc2, 'Cada cifrado debe usar un IV aleatorio distinto');
        assert.equal(decryptPassword(enc1), plain);
        assert.equal(decryptPassword(enc2), plain);
        assert.equal(decryptPassword(''), '');

        // Retrocompatibilidad con formato legacy <32hex>:<cipherHex> (AES-256-CBC)
        const keySecret = process.env.EMAIL_ENCRYPTION_KEY || process.env.JWT_SECRET || 'inv-dev-local-mail-encryption-key-only';
        const key = crypto.createHash('sha256').update(String(keySecret)).digest();
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
        const legacyCipher = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('hex');
        const legacyStored = `${iv.toString('hex')}:${legacyCipher}`;

        assert.equal(decryptPassword(legacyStored), plain);
    });

    it('validateMailHost y resolveAndAssertSafeMailHost bloquean destinos SSRF privados/locales', async () => {
        const blocked = [
            'localhost',
            '127.0.0.1',
            '10.0.0.1',
            '192.168.1.5',
            '172.16.0.1',
            '169.254.169.254',
            '::1',
            'http://smtp.example.com'
        ];
        for (const host of blocked) {
            const check = validateMailHost(host);
            assert.equal(check.valid, false, `Debió bloquear host SSRF: ${host}`);
        }

        assert.equal(validateMailHost('box5644.bluehost.com').valid, true);
        assert.equal(validateMailHost('smtp.gmail.com').valid, true);

        await assert.rejects(
            () => resolveAndAssertSafeMailHost('evil-rebind.example.com', {
                lookup: async () => [{ address: '10.0.0.5', family: 4 }]
            }),
            (err) => err.statusCode === 400
        );

        const resolved = await resolveAndAssertSafeMailHost('mail.example.com', {
            lookup: async () => [{ address: '93.184.216.34', family: 4 }]
        });
        assert.equal(resolved, 'mail.example.com');
    });

    it('sanitizeHeaderValue, parseEmailList y validateAttachments validan correctamente', () => {
        assert.equal(sanitizeHeaderValue('Reporte\r\nBcc: evil@attacker.com\0'), 'Reporte Bcc: evil@attacker.com');

        const parsedList = parseEmailList('uno@empresa.com; dos@empresa.com, tres@empresa.com', { required: true });
        assert.equal(parsedList.valid, true);
        assert.deepEqual(parsedList.emails, ['uno@empresa.com', 'dos@empresa.com', 'tres@empresa.com']);

        const badList = parseEmailList('no-es-correo', { required: true });
        assert.equal(badList.valid, false);

        const allowedExt = ['reporte.pdf', 'corte.xlsx', 'nota.doc', 'datos.csv'].map((filename) => ({
            filename,
            contentType: 'application/octet-stream',
            contentBase64: Buffer.from('contenido-de-prueba').toString('base64')
        }));
        const okRes = validateAttachments(allowedExt);
        assert.equal(okRes.valid, true);
        assert.equal(okRes.attachments.length, 4);

        for (const dangerous of ['virus.exe', 'script.bat']) {
            const resBad = validateAttachments([{
                filename: dangerous,
                contentType: 'application/octet-stream',
                contentBase64: Buffer.from('MZ').toString('base64')
            }]);
            assert.equal(resBad.valid, false, `Debió bloquear adjunto peligroso: ${dangerous}`);
        }

        const tooMany = Array.from({ length: MAX_ATTACHMENTS_COUNT + 1 }, (_, i) => ({
            filename: `f${i}.csv`,
            contentType: 'text/csv',
            contentBase64: Buffer.from('a,b').toString('base64')
        }));
        assert.equal(validateAttachments(tooMany).valid, false);

        const hugeBuf = Buffer.alloc(MAX_TOTAL_ATTACHMENTS_BYTES + 1024, 0x41);
        assert.equal(validateAttachments([{
            filename: 'grande.pdf',
            contentType: 'application/pdf',
            contentBase64: hugeBuf.toString('base64')
        }]).valid, false);
    });

    it('parseRfc822Message parsea un correo multipart con texto y adjunto usando PostalMime', async () => {
        const boundary = '----inv-test-boundary-001';
        const raw = [
            'From: "Pruebas Almacen" <remitente@empresa.com>',
            'To: destino@empresa.com',
            'Subject: Prueba Multipart',
            'Date: Wed, 23 Dec 2026 12:00:00 +0000',
            'MIME-Version: 1.0',
            `Content-Type: multipart/mixed; boundary="${boundary}"`,
            '',
            `--${boundary}`,
            'Content-Type: text/plain; charset="utf-8"',
            '',
            'Hola, adjunto archivo de prueba.',
            `--${boundary}`,
            'Content-Type: text/csv; name="prueba.csv"',
            'Content-Disposition: attachment; filename="prueba.csv"',
            'Content-Transfer-Encoding: base64',
            '',
            Buffer.from('col1,col2\n1,2').toString('base64'),
            `--${boundary}--`,
            ''
        ].join('\r\n');

        const parsed = await parseRfc822Message(Buffer.from(raw, 'utf8'));
        assert.equal(parsed.subject, 'Prueba Multipart');
        assert.equal(parsed.from[0].address, 'remitente@empresa.com');
        assert.match(parsed.text, /Hola, adjunto archivo de prueba/);
        assert.equal(parsed.attachments.length, 1);
        assert.equal(parsed.attachments[0].filename, 'prueba.csv');
        assert.equal(
            Buffer.from(parsed.attachments[0].contentBase64, 'base64').toString('utf8'),
            'col1,col2\n1,2'
        );
    });

    it('sendEmail falla rápido con 400 ante adjunto .exe sin llamar DNS y envía correctamente con transporter mockeado', async () => {
        let dnsCalled = false;
        const baseConfig = {
            email: 'operaciones@empresa.com',
            display_name: 'Operaciones',
            plainPassword: 'secret-password',
            smtp_host: 'smtp.empresa.com',
            smtp_port: 465,
            smtp_secure: true,
            imap_host: 'imap.empresa.com'
        };

        await assert.rejects(
            () => sendEmail(
                baseConfig,
                {
                    to: 'cliente@empresa.com',
                    subject: 'Adjunto peligroso',
                    text: 'test',
                    attachments: [{
                        filename: 'payload.exe',
                        contentType: 'application/octet-stream',
                        contentBase64: Buffer.from('MZ').toString('base64')
                    }]
                },
                {
                    lookup: async () => {
                        dnsCalled = true;
                        return [{ address: '93.184.216.34', family: 4 }];
                    },
                    skipSentAppend: true
                }
            ),
            (err) => err.statusCode === 400
        );
        assert.equal(dnsCalled, false, 'Debe rechazar adjuntos peligrosos antes de resolver DNS');

        let sentOptions = null;
        const result = await sendEmail(
            baseConfig,
            {
                to: 'cliente@empresa.com',
                cc: 'copia@empresa.com',
                subject: 'Corte Diario',
                text: 'Adjunto corte.',
                attachments: [{
                    filename: 'corte.csv',
                    contentType: 'text/csv',
                    contentBase64: Buffer.from('a,b\n1,2').toString('base64')
                }]
            },
            {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                createTransport: () => ({
                    async sendMail(opts) {
                        sentOptions = opts;
                        return { messageId: '<mock-123@empresa.com>', accepted: ['cliente@empresa.com'], rejected: [] };
                    },
                    close() {}
                }),
                skipSentAppend: true
            }
        );

        assert.equal(result.success, true);
        assert.equal(result.messageId, '<mock-123@empresa.com>');
        assert.equal(sentOptions.subject, 'Corte Diario');
        assert.equal(sentOptions.attachments.length, 1);
    });

    it('Rutas /api/email/* protegen contra IDOR, SSRF, exposición de contraseña y escalación RBAC', async () => {
        const originalQuery = pool.query;
        const storedEncrypted = encryptPassword('existing-pass');

        try {
            // 1. GET /email/config usa req.user.id (ignora ?userId=999) y oculta password
            const getCfgLayer = getRouteLayer('/email/config', 'get');
            const getCfgHandler = getCfgLayer.route.stack[getCfgLayer.route.stack.length - 1].handle;
            let queriedUserId = null;
            pool.query = async (sql, params) => {
                if (sql.includes('FROM user_email_accounts')) {
                    queriedUserId = params[0];
                    return [[{
                        id: 'acc-7',
                        userId: 7,
                        email: 'user7@empresa.com',
                        password: storedEncrypted,
                        imap_host: 'imap.gmail.com',
                        imap_port: 993,
                        imap_secure: 1,
                        smtp_host: 'smtp.gmail.com',
                        smtp_port: 465,
                        smtp_secure: 1
                    }]];
                }
                return [[]];
            };
            const resGetCfg = createMockRes();
            await getCfgHandler(
                { query: { userId: '999' }, user: { id: 7, username: 'op7', role: 'user' } },
                resGetCfg
            );
            assert.equal(queriedUserId, 7);
            assert.equal(resGetCfg.state.body.hasPassword, true);
            assert.equal('password' in resGetCfg.state.body, false);

            // 2. POST /email/config rechaza SSRF (127.0.0.1), cifra nueva clave y preserva si viene vacía
            const postCfgLayer = getRouteLayer('/email/config', 'post');
            const postCfgHandler = postCfgLayer.route.stack[postCfgLayer.route.stack.length - 1].handle;

            const resSsrf = createMockRes();
            await postCfgHandler(
                {
                    user: { id: 7, username: 'op7', role: 'user' },
                    body: {
                        email: 'op7@empresa.com',
                        password: 'abc',
                        imap_host: '127.0.0.1',
                        smtp_host: 'smtp.gmail.com'
                    }
                },
                resSsrf
            );
            assert.equal(resSsrf.state.status, 400);

            let savedPasswordInsert = null;
            let savedPasswordUpdate = null;
            pool.query = async (sql, params) => {
                if (sql.includes('FROM user_email_accounts')) {
                    return [[]];
                }
                if (sql.includes('INSERT INTO user_email_accounts')) {
                    savedPasswordInsert = params[6];
                    return [{ affectedRows: 1 }];
                }
                if (sql.includes('INSERT INTO system_logs')) {
                    return [{ affectedRows: 1 }];
                }
                return [[]];
            };
            const resInsert = createMockRes();
            await postCfgHandler(
                {
                    user: { id: 7, username: 'op7', role: 'user' },
                    body: {
                        email: 'op7@empresa.com',
                        password: 'MyPlainPassword!99',
                        imap_host: 'imap.gmail.com',
                        smtp_host: 'smtp.gmail.com'
                    }
                },
                resInsert
            );
            assert.equal(resInsert.state.status, 200);
            assert.ok(String(savedPasswordInsert).startsWith('gcm:'));
            assert.equal(decryptPassword(savedPasswordInsert), 'MyPlainPassword!99');

            pool.query = async (sql, params) => {
                if (sql.includes('FROM user_email_accounts')) {
                    return [[{
                        id: 'acc-7',
                        userId: 7,
                        email: 'op7@empresa.com',
                        password: storedEncrypted,
                        imap_host: 'imap.gmail.com',
                        imap_port: 993,
                        imap_secure: 1,
                        smtp_host: 'smtp.gmail.com',
                        smtp_port: 465,
                        smtp_secure: 1
                    }]];
                }
                if (sql.includes('UPDATE user_email_accounts')) {
                    savedPasswordUpdate = params[4];
                    return [{ affectedRows: 1 }];
                }
                if (sql.includes('INSERT INTO system_logs')) {
                    return [{ affectedRows: 1 }];
                }
                return [[]];
            };
            const resPreserve = createMockRes();
            await postCfgHandler(
                {
                    user: { id: 7, username: 'op7', role: 'user' },
                    body: {
                        email: 'op7@empresa.com',
                        password: '',
                        imap_host: 'imap.gmail.com',
                        smtp_host: 'smtp.gmail.com'
                    }
                },
                resPreserve
            );
            assert.equal(resPreserve.state.status, 200);
            assert.equal(savedPasswordUpdate, storedEncrypted);

            // 3. POST /email/send: 403 sin permisos, 400 sin configurar, 400 con .exe
            const sendLayer = getRouteLayer('/email/send', 'post');
            const sendAuthMw = sendLayer.route.stack[sendLayer.route.stack.length - 2].handle;
            const sendHandler = sendLayer.route.stack[sendLayer.route.stack.length - 1].handle;

            const res403 = createMockRes();
            let calledNext = false;
            sendAuthMw(
                {
                    user: { id: 8, username: 'viewer', role: 'user', permissions: { dashboard: { view: true } } },
                    body: { entityType: 'daily_cut' }
                },
                res403,
                () => { calledNext = true; }
            );
            assert.equal(calledNext, false);
            assert.equal(res403.state.status, 403);

            pool.query = async (sql) => {
                if (sql.includes('FROM user_email_accounts')) return [[]];
                return [[]];
            };
            const resUnconf = createMockRes();
            await sendHandler(
                { user: { id: 7, username: 'op7', role: 'admin' }, body: { to: 'a@b.com', subject: 'Hola' } },
                resUnconf
            );
            assert.equal(resUnconf.state.status, 400);
            assert.equal(resUnconf.state.body.code, 'EMAIL_NOT_CONFIGURED');

            pool.query = async (sql) => {
                if (sql.includes('FROM user_email_accounts')) {
                    return [[{
                        id: 'acc-7',
                        userId: 7,
                        email: 'op7@empresa.com',
                        password: storedEncrypted,
                        imap_host: 'imap.gmail.com',
                        smtp_host: 'smtp.gmail.com',
                        smtp_port: 465,
                        smtp_secure: 1
                    }]];
                }
                return [{ affectedRows: 1 }];
            };
            const resExe = createMockRes();
            await sendHandler(
                {
                    user: { id: 7, username: 'op7', role: 'admin' },
                    body: {
                        to: 'destino@empresa.com',
                        subject: 'Malware test',
                        text: 'body',
                        attachments: [{
                            filename: 'bad.exe',
                            contentType: 'application/octet-stream',
                            contentBase64: Buffer.from('MZ').toString('base64')
                        }]
                    }
                },
                resExe
            );
            assert.equal(resExe.state.status, 400);

            // 4. GET /email/history: aísla no-admin aunque envíe scope=all; admin sí ve todo
            const histLayer = getRouteLayer('/email/history', 'get');
            const histHandler = histLayer.route.stack[histLayer.route.stack.length - 1].handle;
            let lastSql = '';
            let lastParams = [];
            pool.query = async (sql, params) => {
                lastSql = sql;
                lastParams = params;
                return [[{ id: 'h1', attachments_meta: '[]' }]];
            };

            const resNonAdmin = createMockRes();
            await histHandler(
                { user: { id: 7, role: 'user' }, query: { scope: 'all', limit: '20' } },
                resNonAdmin
            );
            assert.equal(resNonAdmin.state.status, 200);
            assert.match(lastSql, /WHERE userId = \?/);
            assert.equal(lastParams[0], 7);

            const resAdmin = createMockRes();
            await histHandler(
                { user: { id: 1, role: 'admin' }, query: { scope: 'all', limit: '20' } },
                resAdmin
            );
            assert.equal(resAdmin.state.status, 200);
            assert.equal(/WHERE userId = \?/.test(lastSql), false);
        } finally {
            pool.query = originalQuery;
        }
    });

    it('Generadores returnFile: true devuelven archivo en Base64 válido no vacío', () => {
        const csvFile = downloadCSV(['col1,col2', 'valor1,123'], 'prueba.csv', { returnFile: true });
        assert.equal(csvFile.filename, 'prueba.csv');
        assert.match(csvFile.contentType, /text\/csv/);
        assert.ok(csvFile.size > 0);
        assert.ok(csvFile.contentBase64.length > 0);

        const wordCut = exportSummary2Word({
            clientName: 'CLIENTE PRUEBA',
            startDate: '2026-12-01',
            endDate: '2026-12-10',
            daysCount: 10,
            congeladosRows: [],
            preparadosRows: [],
            servicesData: [],
            returnFile: true
        });
        assert.ok(wordCut.filename.endsWith('.doc'));
        assert.ok(wordCut.size > 0);
        assert.ok(wordCut.contentBase64.length > 0);

        const wordNote = downloadMovementNoteWord({
            movement: {
                id: 'm1',
                type: 'out',
                refType: 'Remisión',
                refNumber: '100-1',
                date: '2026-12-10',
                items: [{ productId: 'p1', qtyUnits: 10, qtyPounds: 50, qtyBaskets: 2 }]
            },
            products: [{ id: 'p1', sku: '33000001', description: 'POLLO PRUEBA', category: 'Congelados' }],
            settings: { name: 'Inventario' },
            returnFile: true
        });
        assert.ok(wordNote.filename.endsWith('.doc'));
        assert.ok(wordNote.size > 0);
        assert.ok(wordNote.contentBase64.length > 0);
    });

    it('extractInlineDataImages, sanitizeOutgoingEmailHtml y sendEmail procesan tablas e imágenes inline CID', async () => {
        const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const dirtyHtml = `
            <script>alert('xss')</script>
            <iframe src="https://evil.example"></iframe>
            <p onclick="evil()">Hola <strong>mundo</strong></p>
            <a href="javascript:alert(1)">malo</a>
            <a href="https://empresa.com">bueno</a>
            <table border="1"><tr><th colspan="2">Resumen</th></tr><tr><td>A</td><td rowspan="1">$10.00</td></tr></table>
            <img src="data:image/png;base64,${tinyPngB64}" onerror="alert(2)" alt="captura" />
        `;

        const extracted = extractInlineDataImages(dirtyHtml, { existingBytes: 0 });
        assert.equal(extracted.inlineAttachments.length, 1);
        assert.equal(extracted.inlineAttachments[0].contentDisposition, 'inline');
        assert.match(extracted.inlineAttachments[0].cid, /^inline-1-[a-f0-9]{8}@inventario\.local$/);
        assert.match(extracted.html, /src="cid:inline-1-/);
        assert.equal(extracted.html.includes('data:image/png'), false);

        const sanitized = sanitizeOutgoingEmailHtml(extracted.html);
        assert.equal(/<script|<iframe|onerror=|onclick=|javascript:/i.test(sanitized), false);
        assert.match(sanitized, /<table/i);
        assert.match(sanitized, /colspan="2"/i);
        assert.match(sanitized, /href="https:\/\/empresa\.com"/i);

        // Exceso de cuota combinada > 10 MB debe fallar con 400
        assert.throws(
            () => extractInlineDataImages(dirtyHtml, {
                existingBytes: MAX_TOTAL_ATTACHMENTS_BYTES,
                maxTotalBytes: MAX_TOTAL_ATTACHMENTS_BYTES
            }),
            (err) => err.statusCode === 400
        );

        let capturedMail = null;
        const result = await sendEmail(
            {
                email: 'ops@empresa.com',
                plainPassword: 'secret',
                smtp_host: 'smtp.empresa.com',
                smtp_port: 465,
                smtp_secure: true,
                imap_host: 'imap.empresa.com'
            },
            {
                to: 'cliente@empresa.com',
                subject: 'Reporte con tabla e imagen',
                html: dirtyHtml
            },
            {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                createTransport: () => ({
                    async sendMail(opts) {
                        capturedMail = opts;
                        return { messageId: '<cid-test@empresa.com>', accepted: ['cliente@empresa.com'], rejected: [] };
                    },
                    close() {}
                }),
                skipSentAppend: true
            }
        );

        assert.equal(result.success, true);
        assert.equal(result.inlineImagesCount, 1);
        assert.equal(capturedMail.attachments.length, 1);
        assert.equal(capturedMail.attachments[0].contentDisposition, 'inline');
        assert.match(capturedMail.html, /src="cid:inline-1-/);
        assert.equal(/<script/i.test(capturedMail.html), false);
        assert.match(capturedMail.text, /Hola mundo/);
        assert.match(capturedMail.text, /Resumen/);
    });

    it('emailHtmlUtils convierte TSV, limpia HTML de Excel, genera tablas y valida adjuntos en cliente', () => {
        const tsv = 'SKU\tProducto\tTotal\n33000001\tPollo\t$25.50\n33000002\tAlita\t$14.00';
        const tsvHtml = tsvTextToHtmlTable(tsv);
        assert.ok(tsvHtml);
        assert.match(tsvHtml, /<table/i);
        assert.match(tsvHtml, /<thead>/i);
        assert.match(tsvHtml, /33000001/);
        assert.equal(tsvTextToHtmlTable('Texto normal sin tabuladores'), null);

        const excelDirty = '<!--StartFragment--><html><head><style>.xl{color:red;}</style><xml><o:OfficeDocumentSettings/></xml></head><body><table class="xl65"><tr><th colspan="2">T</th></tr><tr><td>1</td><td rowspan="2">2</td></tr></table></body></html><!--EndFragment-->';
        const cleaned = normalizeEmailTableHtml(excelDirty);
        assert.equal(/<style|<xml|<!--|class=/i.test(cleaned), false);
        assert.match(cleaned, /border-collapse:\s*collapse/i);
        assert.match(cleaned, /colspan="2"/i);
        assert.match(cleaned, /rowspan="2"/i);

        const editable = buildEditableTableHtml(4, 3);
        assert.match(editable, /Columna 1/);
        assert.match(editable, /Columna 3/);

        const summary = buildSummaryTableHtml({
            title: 'Resumen Corte',
            subtitle: '01/12/2026 al 10/12/2026',
            columns: [{ label: 'Concepto', align: 'left' }, { label: 'Monto', align: 'right' }],
            rows: [['Almacenaje', '$100.00']],
            footerRows: [['TOTAL', '$113.00']]
        });
        assert.match(summary, /Resumen Corte/);
        assert.match(summary, /text-align:\s*right/i);
        assert.match(summary, /\$113\.00/);

        const htmlFromPlain = plainTextToHtml('Linea 1\nLinea 2\n\n<script>');
        assert.match(htmlFromPlain, /&lt;script&gt;/);
        assert.match(htmlToPlainText(summary), /Almacenaje\t\$100\.00/);

        const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        assert.ok(estimateInlineDataImagesBytes(`<img src="data:image/png;base64,${tinyPngB64}" />`) > 0);

        assert.equal(validateClientFile({ name: 'reporte.pdf', size: 1024 }, []).valid, true);
        assert.equal(validateClientFile({ name: 'virus.exe', size: 512 }, []).valid, false);
        assert.equal(validateClientFile({ name: 'vacio.csv', size: 0 }, []).valid, false);
        assert.equal(
            validateClientFile(
                { name: 'extra.pdf', size: 100 },
                Array.from({ length: MAX_EMAIL_ATTACHMENTS }, (_, i) => ({ filename: `a${i}.pdf`, size: 10 }))
            ).valid,
            false
        );
        assert.equal(
            validateClientFile(
                { name: 'pesado.pdf', size: 1024 },
                [{ filename: 'base.pdf', size: MAX_EMAIL_TOTAL_BYTES }]
            ).valid,
            false
        );
    });

    it('normalizeEmailGlobalSettings y sendEmail aplican replyTo, dominios permitidos y bloqueo de imágenes inline', async () => {
        const normalized = normalizeEmailGlobalSettings({
            defaultImapHost: 'imap.empresa.com',
            defaultSmtpHost: 'smtp.empresa.com',
            maxAttachmentMb: 99,
            maxAttachmentsCount: 0,
            allowedRecipientDomains: ' @EMPRESA.COM, cliente.sv; invalid domain ',
            defaultSignatureHtml: '<p>Firma</p><script>alert(1)</script>'
        });
        assert.equal(normalized.maxAttachmentMb, 10);
        assert.equal(normalized.maxAttachmentsCount, 1);
        assert.deepEqual(normalized.allowedRecipientDomains, ['empresa.com', 'cliente.sv']);
        assert.equal(/<script/i.test(normalized.defaultSignatureHtml), false);

        const baseCfg = {
            email: 'remitente@empresa.com',
            auth_username: 'smtp-login-user',
            reply_to: 'respuestas@empresa.com',
            plainPassword: 'secret',
            smtp_host: 'smtp.empresa.com',
            smtp_port: 465,
            smtp_secure: true
        };

        // Bloquear dominio externo si hay lista blanca
        await assert.rejects(
            () => sendEmail(
                baseCfg,
                { to: 'alguien@externo.org', subject: 'Prueba', text: 'Hola' },
                {
                    policy: { ...normalized, allowedRecipientDomains: ['empresa.com'] },
                    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                    skipSentAppend: true
                }
            ),
            (err) => err.statusCode === 400
        );

        // Bloquear imagen inline si allowInlineImages === false
        const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        await assert.rejects(
            () => sendEmail(
                baseCfg,
                {
                    to: 'cliente@empresa.com',
                    subject: 'Imagen inline',
                    html: `<img src="data:image/png;base64,${tinyPngB64}" />`
                },
                {
                    policy: { ...normalized, allowInlineImages: false },
                    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                    skipSentAppend: true
                }
            ),
            (err) => err.statusCode === 400
        );

        // Aceptar dominio permitido y enviar replyTo correcto
        let captured = null;
        const okRes = await sendEmail(
            baseCfg,
            { to: 'cliente@empresa.com', subject: 'Permitido', text: 'Ok' },
            {
                policy: { ...normalized, allowedRecipientDomains: ['empresa.com'] },
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                createTransport: () => ({
                    async sendMail(opts) {
                        captured = opts;
                        return { messageId: '<policy-ok@empresa.com>', accepted: ['cliente@empresa.com'], rejected: [] };
                    },
                    close() {}
                }),
                skipSentAppend: true
            }
        );
        assert.equal(okRes.success, true);
        assert.equal(captured.replyTo, 'respuestas@empresa.com');
    });

    it('Rutas /email/global-settings protegen escritura solo para admin y emailSettingsUtils resuelve precedencia', async () => {
        const originalQuery = pool.query;
        try {
            const putGlobalLayer = getRouteLayer('/email/global-settings', 'put');
            const putGlobalHandler = putGlobalLayer.route.stack[putGlobalLayer.route.stack.length - 1].handle;

            const res403 = createMockRes();
            await putGlobalHandler(
                { user: { id: 5, role: 'user' }, body: { defaultImapHost: 'imap.gmail.com' } },
                res403
            );
            assert.equal(res403.state.status, 403);

            const resSsrf = createMockRes();
            await putGlobalHandler(
                { user: { id: 1, role: 'admin' }, body: { defaultImapHost: '127.0.0.1', defaultSmtpHost: 'smtp.gmail.com' } },
                resSsrf
            );
            assert.equal(resSsrf.state.status, 400);

            let savedCfgJson = null;
            pool.query = async (sql, params) => {
                if (sql.includes('INSERT INTO system_config')) {
                    savedCfgJson = params[0];
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 1 }];
            };
            const resAdmin = createMockRes();
            await putGlobalHandler(
                {
                    user: { id: 1, username: 'admin', role: 'admin' },
                    body: {
                        defaultImapHost: 'imap.gmail.com',
                        defaultSmtpHost: 'smtp.gmail.com',
                        maxAttachmentMb: 8,
                        maxAttachmentsCount: 6,
                        allowedRecipientDomains: ['empresa.com']
                    }
                },
                resAdmin
            );
            assert.equal(resAdmin.state.status, 200);
            assert.equal(resAdmin.state.body.settings.maxAttachmentMb, 8);
            assert.ok(savedCfgJson && savedCfgJson.includes('empresa.com'));
        } finally {
            pool.query = originalQuery;
        }

        // emailSettingsUtils
        assert.equal(
            renderEmailTemplate('Corte {{titulo}} — {{total}}', { titulo: 'Noviembre', total: '$100.00' }),
            'Corte Noviembre — $100.00'
        );
        assert.equal(
            mergeRecipientEmail('a@b.com, c@d.com', 'A@B.com'),
            'a@b.com, c@d.com'
        );
        assert.equal(
            mergeRecipientEmail('a@b.com', 'nuevo@empresa.com'),
            'a@b.com, nuevo@empresa.com'
        );

        const resolved = resolveDocumentEmailDefaults({
            entityType: 'daily_cut',
            config: {
                default_to: 'default@empresa.com',
                default_cc: 'cc@empresa.com',
                default_bcc: 'bcc@empresa.com',
                signature_html: '<p><strong>Firma Usuario</strong></p>',
                preferences: { saveToSent: false, autoIncludeTable: false },
                templates: {
                    daily_cut: {
                        to: 'plantilla@cliente.com',
                        subject: 'Plantilla {{titulo}}',
                        body: 'Total: {{total}}',
                        defaultFormats: ['pdf'],
                        includeTable: true
                    }
                },
                globalSettings: { defaultSaveToSent: true }
            },
            fallbackSubject: 'Fallback',
            fallbackBody: 'Fallback body',
            variables: { titulo: 'Diciembre', total: '$250.00' },
            attachmentOptions: [
                { id: 'pdf', defaultChecked: false },
                { id: 'xlsx', defaultChecked: true }
            ]
        });

        assert.equal(resolved.to, 'plantilla@cliente.com');
        assert.equal(resolved.cc, 'cc@empresa.com');
        assert.equal(resolved.bcc, 'bcc@empresa.com');
        assert.equal(resolved.subject, 'Plantilla Diciembre');
        assert.match(resolved.bodyHtml, /Total: \$250\.00/);
        assert.match(resolved.bodyHtml, /Firma Usuario/);
        assert.equal(resolved.saveToSent, false);
        assert.equal(resolved.autoIncludeTable, true);
        assert.deepEqual(resolved.selectedIds, { pdf: true, xlsx: false });
    });

    it('Bandeja Sent muestra destinatarios (Para / CC) y bandeja de origen, y fetchFolderMessages extrae to/cc/bcc', async () => {
        const mailboxes = [
            { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
            { path: 'INBOX.Sent', name: 'Sent', specialUse: '\\Sent' },
            { path: 'CustomOut', name: 'Archivo Saliente', specialUse: null }
        ];

        assert.equal(isOutgoingMailbox('INBOX', mailboxes), false);
        assert.equal(isOutgoingMailbox('Sent', mailboxes), true);
        assert.equal(isOutgoingMailbox('INBOX.Sent', mailboxes), true);
        assert.equal(isOutgoingMailbox('Enviados', []), true);
        assert.equal(isOutgoingMailbox('[Gmail]/Sent Mail', []), true);
        assert.equal(isOutgoingMailbox('Drafts', []), true);
        assert.equal(isOutgoingMailbox('CustomOut', mailboxes, 'CustomOut'), true);

        assert.equal(formatEmailParty({ name: 'Corina Sosa', address: 'corina.sosah@sipesv.com' }), 'Corina Sosa <corina.sosah@sipesv.com>');
        assert.equal(formatEmailParty({ name: 'raul.sosa@sipesv.com', address: 'raul.sosa@sipesv.com' }), 'raul.sosa@sipesv.com');

        const sentMsg = {
            uid: 101,
            subject: 'cierre al dia 22 de diciembre 2026',
            from: { name: 'raul.sosa@sipesv.com', address: 'raul.sosa@sipesv.com' },
            to: [
                { name: 'Corina Sosa', address: 'corina.sosah@sipesv.com' },
                { name: 'marcela.sosa@sipesv.com', address: 'marcela.sosa@sipesv.com' }
            ],
            cc: [
                { name: 'yinmy.cruz@somoscmi.com', address: 'yinmy.cruz@somoscmi.com' }
            ]
        };

        const sentSummary = formatMessageListSummary(sentMsg, {
            isOutgoing: true,
            ownEmail: 'raul.sosa@sipesv.com'
        });
        assert.equal(sentSummary.primaryLabel, 'Para: Corina Sosa <corina.sosah@sipesv.com>, marcela.sosa@sipesv.com');
        assert.equal(sentSummary.secondaryLabel, 'CC: yinmy.cruz@somoscmi.com');
        assert.equal(sentSummary.mailboxLabel, 'raul.sosa@sipesv.com');
        assert.match(sentSummary.tooltip, /Bandeja de salida: raul\.sosa@sipesv\.com/);

        const inboxMsg = {
            uid: 50,
            subject: 'INGRESO DE CONTENEDOR N° 6174',
            from: { name: 'Almacenamiento', address: 'almacenamiento@sipesv.com' },
            to: [{ name: 'raul.sosa@sipesv.com', address: 'raul.sosa@sipesv.com' }]
        };
        const inboxSummary = formatMessageListSummary(inboxMsg, {
            isOutgoing: false,
            ownEmail: 'raul.sosa@sipesv.com'
        });
        assert.equal(inboxSummary.primaryLabel, 'Almacenamiento <almacenamiento@sipesv.com>');
        assert.equal(inboxSummary.secondaryLabel, '');
        assert.equal(inboxSummary.mailboxLabel, '');

        // Responder sobre un correo enviado en Sent dirige a los destinatarios originales, no a sí mismo
        const replyOnSent = resolveReplyRecipients(
            {
                from: [{ name: 'Raul', address: 'raul.sosa@sipesv.com' }],
                to: [{ address: 'corina.sosah@sipesv.com' }, { address: 'marcela.sosa@sipesv.com' }],
                cc: [{ address: 'yinmy.cruz@somoscmi.com' }]
            },
            { ownEmail: 'raul.sosa@sipesv.com', replyAll: true }
        );
        assert.equal(replyOnSent.to, 'corina.sosah@sipesv.com, marcela.sosa@sipesv.com');
        assert.equal(replyOnSent.cc, 'yinmy.cruz@somoscmi.com');

        // fetchFolderMessages con ImapFlow mockeado extrae to, cc y bcc
        class FakeImapClient {
            constructor() {
                this.mailbox = { exists: 1 };
            }
            async connect() {}
            async getMailboxLock() { return { release() {} }; }
            async *fetch() {
                yield {
                    uid: 42,
                    seq: 1,
                    envelope: {
                        subject: 'Cierre Quincenal',
                        from: [{ name: 'Raul', address: 'raul.sosa@sipesv.com' }],
                        to: [{ name: 'Cliente', address: 'cliente@empresa.com' }],
                        cc: [{ name: '', address: 'copia@empresa.com' }],
                        bcc: [],
                        date: '2026-12-23T16:30:00.000Z'
                    },
                    flags: new Set(['\\Seen']),
                    bodyStructure: { disposition: 'attachment' },
                    size: 392806
                };
            }
            async logout() {}
        }

        const fetched = await fetchFolderMessages(
            {
                email: 'raul.sosa@sipesv.com',
                plainPassword: 'secret',
                imap_host: 'box5644.bluehost.com',
                imap_port: 993,
                imap_secure: true
            },
            'Sent',
            25,
            {
                ImapFlow: FakeImapClient,
                lookup: async () => [{ address: '93.184.216.34', family: 4 }]
            }
        );
        assert.equal(fetched.length, 1);
        assert.equal(fetched[0].to[0].address, 'cliente@empresa.com');
        assert.equal(fetched[0].cc[0].address, 'copia@empresa.com');
        assert.equal(fetched[0].hasAttachments, true);
    });

    it('Asignación de correo a usuario (migración 010, /users, /email/config) e ingreso al sistema por correo o usuario (/auth/login)', async () => {
        // 1. Migración 010 vincula automáticamente correos de user_email_accounts hacia users.email
        const mig010 = MIGRATIONS.find((m) => m.version === '010_user_assigned_email_and_login');
        assert.ok(mig010, 'Migración 010_user_assigned_email_and_login debe existir');

        const migUpdates = [];
        await mig010.run({
            query: async (sql, params) => {
                if (sql.includes("SHOW COLUMNS FROM users LIKE 'email'")) return [[]];
                if (sql.includes('SELECT id, email FROM users')) {
                    return [[
                        { id: 1, email: null },
                        { id: 2, email: 'ya.asignado@sipesv.com' }
                    ]];
                }
                if (sql.includes('SELECT userId, email FROM user_email_accounts')) {
                    return [[
                        { userId: 1, email: 'Raul.Sosa@sipesv.com' },
                        { userId: 1, email: 'ya.asignado@sipesv.com' }
                    ]];
                }
                if (sql.startsWith('UPDATE users SET email = ?')) {
                    migUpdates.push(params);
                    return [{ affectedRows: 1 }];
                }
                if (sql.includes('SHOW INDEX')) return [[]];
                return [[]];
            }
        });
        assert.deepEqual(migUpdates, [['raul.sosa@sipesv.com', 1]]);

        const originalQuery = pool.query;
        try {
            // 2. POST /users rechaza correo duplicado asignado a otro usuario con 409
            const postUserHandler = getRouteLayer('/users', 'post').route.stack.at(-1).handle;
            pool.query = async (sql) => {
                if (sql.includes('FROM users WHERE (LOWER(email)')) {
                    return [[{ id: 1, username: 'raul', email: 'raul.sosa@sipesv.com' }]];
                }
                return [[]];
            };
            const resDupUserEmail = createMockRes();
            await postUserHandler(
                {
                    user: { id: 1, username: 'admin', role: 'admin' },
                    body: {
                        username: 'nuevo_op',
                        email: 'raul.sosa@sipesv.com',
                        password: 'Password123!',
                        role: 'user'
                    }
                },
                resDupUserEmail
            );
            assert.equal(resDupUserEmail.state.status, 409);
            assert.match(resDupUserEmail.state.body.error, /ya está asignado a otro usuario/i);

            // 3. POST /email/config bloquea cuando un no-admin intenta usar un correo distinto al asignado a su usuario (403)
            //    o un correo perteneciente a otro usuario (409)
            const postEmailCfgHandler = getRouteLayer('/email/config', 'post').route.stack.at(-1).handle;
            pool.query = async (sql) => {
                if (sql.includes('SELECT email FROM users WHERE id = ?')) {
                    return [[{ email: 'almacen@sipesv.com' }]];
                }
                return [[]];
            };
            const resMismatchEmail = createMockRes();
            await postEmailCfgHandler(
                {
                    user: { id: 12, username: 'almacen1', role: 'user', email: 'almacen@sipesv.com' },
                    body: {
                        email: 'otro@sipesv.com',
                        password: 'SecretPass123',
                        imap_host: 'box5644.bluehost.com',
                        smtp_host: 'box5644.bluehost.com'
                    }
                },
                resMismatchEmail
            );
            assert.equal(resMismatchEmail.state.status, 403);
            assert.match(resMismatchEmail.state.body.error, /tiene asignado el correo/i);

            pool.query = async (sql) => {
                if (sql.includes('SELECT email FROM users WHERE id = ?')) return [[]];
                if (sql.includes('SELECT id, username FROM users WHERE LOWER(email)')) {
                    return [[{ id: 1, username: 'raul' }]];
                }
                return [[]];
            };
            const resTakenEmail = createMockRes();
            await postEmailCfgHandler(
                {
                    user: { id: 12, username: 'almacen1', role: 'admin' },
                    body: {
                        email: 'raul.sosa@sipesv.com',
                        password: 'SecretPass123',
                        imap_host: 'box5644.bluehost.com',
                        smtp_host: 'box5644.bluehost.com'
                    }
                },
                resTakenEmail
            );
            assert.equal(resTakenEmail.state.status, 409);

            // 4. POST /auth/login permite iniciar sesión tanto por nombre de usuario como por correo electrónico asignado
            const { createRequire } = await import('node:module');
            const reqFn = createRequire(import.meta.url);
            const bcryptLib = reqFn('bcryptjs');
            const validHash = await bcryptLib.hash('ClaveSegura2026!', 10);

            const loginLayer = getRouteLayer('/auth/login', 'post');
            const loginHandler = loginLayer.route.stack.at(-1).handle;

            pool.query = async (sql, params) => {
                if (sql.includes('FROM users u') && sql.includes('LOWER(u.username) = LOWER(?)')) {
                    const ident = String(params[0] || '').toLowerCase();
                    if (ident === 'raul' || ident === 'raul.sosa@sipesv.com') {
                        return [[{
                            id: 1,
                            username: 'raul',
                            email: 'raul.sosa@sipesv.com',
                            password: validHash,
                            role: 'admin',
                            role_id: 1,
                            roleName: 'Administrador',
                            isActive: 1,
                            permissions: null
                        }]];
                    }
                    return [[]];
                }
                return [{ affectedRows: 1 }];
            };

            const resLoginByEmail = createMockRes();
            await loginHandler(
                {
                    body: { username: 'RAUL.SOSA@SIPESV.COM', password: 'ClaveSegura2026!' },
                    headers: { 'user-agent': 'NodeTest' },
                    socket: { remoteAddress: '127.0.0.1' }
                },
                resLoginByEmail
            );
            assert.equal(resLoginByEmail.state.status, 200);
            assert.equal(resLoginByEmail.state.body.success, true);
            assert.equal(resLoginByEmail.state.body.user.username, 'raul');
            assert.equal(resLoginByEmail.state.body.user.email, 'raul.sosa@sipesv.com');
            assert.ok(resLoginByEmail.state.body.token);

            const resLoginByUsername = createMockRes();
            await loginHandler(
                {
                    body: { username: 'raul', password: 'ClaveSegura2026!' },
                    headers: { 'user-agent': 'NodeTest' },
                    socket: { remoteAddress: '127.0.0.1' }
                },
                resLoginByUsername
            );
            assert.equal(resLoginByUsername.state.status, 200);
            assert.equal(resLoginByUsername.state.body.success, true);
            assert.equal(resLoginByUsername.state.body.user.username, 'raul');
            assert.equal(resLoginByUsername.state.body.user.email, 'raul.sosa@sipesv.com');
        } finally {
            pool.query = originalQuery;
        }
    });

    it('Soporta múltiples destinatarios Para/CC/CCO (saltos de línea, espacios, encabezados Outlook) y conversión de tamaños de letra', () => {
        const complexList = '"Corina Sosa" <corina.sosah@sipesv.com>, Marcela <marcela.sosa@sipesv.com>;\nyinmy.cruz@somoscmi.com rafael.garcia@somoscmi.com';
        const backendParsed = parseEmailList(complexList, { required: true, fieldLabel: 'Para' });
        assert.equal(backendParsed.valid, true);
        assert.deepEqual(backendParsed.emails, [
            'corina.sosah@sipesv.com',
            'marcela.sosa@sipesv.com',
            'yinmy.cruz@somoscmi.com',
            'rafael.garcia@somoscmi.com'
        ]);

        const clientParsed = splitRecipientTokens(`${complexList}, correo_invalido`);
        assert.deepEqual(clientParsed.validEmails, [
            'corina.sosah@sipesv.com',
            'marcela.sosa@sipesv.com',
            'yinmy.cruz@somoscmi.com',
            'rafael.garcia@somoscmi.com'
        ]);
        assert.deepEqual(clientParsed.invalidTokens, ['correo_invalido']);

        const merged = mergeRecipientEmail('uno@empresa.com', 'UNO@empresa.com; "Dos" <dos@empresa.com>');
        assert.equal(merged, 'uno@empresa.com, dos@empresa.com');

        // Tamaños de fuente y normalización de etiquetas <font> a <span style="...">
        assert.ok(EMAIL_FONT_SIZES.some((s) => s.value === '18px'));
        assert.ok(EMAIL_FONT_FAMILIES.length >= 6);

        const legacyFontHtml = '<p><font size="5" face="Verdana" color="#0067c0">Título Importante</font></p>';
        const normalizedSpan = convertLegacyFontTagsToSpans(legacyFontHtml);
        assert.equal(/<font\b/i.test(normalizedSpan), false);
        assert.match(normalizedSpan, /font-size:\s*20px/);
        assert.match(normalizedSpan, /font-family:\s*Verdana/);
        assert.match(normalizedSpan, /color:\s*#0067c0/);

        const wrapped = wrapEmailHtmlDocument('<font size="4">Texto\u200B</font>');
        assert.equal(wrapped.includes('\u200B'), false);
        assert.match(wrapped, /font-size:\s*16px/);
    });

    it('Genera tablas HTML copiables y adjuntos Excel/Word/CSV de Movimientos, Cortes Diarios y Cortes de Seguro', async () => {
        const sampleProducts = [
            { id: 'p1', sku: '33000410', description: 'MEDALLON F 2200 G', category: 'Congelados', price: 2.5 }
        ];
        const sampleMovement = {
            id: 'mov-6174',
            type: 'in',
            equipment: '6174 -20RT-416 GUATE',
            carrier: 'Transporte Frío',
            seal: 'M-991',
            refType: 'COMP DE TRASLADO',
            refNumber: '362507',
            date: '2026-12-24',
            timeStart: '06:00',
            timeEnd: '07:40',
            items: [{ productId: 'p1', temperature: -14, qtyUnits: 2300, qtyPounds: 9982.5, qtyBaskets: 0 }],
            services: [{ description: 'Descarga y Carga Rastra', quantity: 1, value: 54 }]
        };

        const movTable = buildSingleMovementEmailTable(sampleMovement, { products: sampleProducts });
        assert.match(movTable.subject, /362507/);
        assert.match(movTable.html, /6174 -20RT-416 GUATE/);
        assert.match(movTable.html, /MEDALLON F 2200 G/);
        assert.match(movTable.html, /-14(?:\.0)?\s*°C/);
        assert.match(movTable.html, /Descarga y Carga Rastra/);

        const movXlsx = await generateSingleMovementAttachmentFile(sampleMovement, 'xlsx', { products: sampleProducts });
        assert.ok(movXlsx.filename.endsWith('.xlsx'));
        assert.ok(movXlsx.contentBase64.length > 50);

        const listTable = buildMovementsListEmailTable([sampleMovement], {
            products: sampleProducts,
            startDate: '2026-12-01',
            endDate: '2026-12-24'
        });
        assert.match(listTable.html, /ENTRADA/);
        assert.match(listTable.html, /33000410/);

        const listCsv = await generateMovementsListAttachmentFile([sampleMovement], 'csv', { products: sampleProducts });
        assert.ok(listCsv.filename.endsWith('.csv'));
        assert.ok(listCsv.size > 0);

        const sampleDailyCut = {
            id: 'dc-22dic',
            title: 'Cierre al día 22 de diciembre 2026',
            clientName: 'Avícola Salvadoreña, S.A. de C.V.',
            startDate: '2026-12-16',
            endDate: '2026-12-22',
            congeladosData: [
                { fecha: '2026-12-16', descripcion: 'Congelado', stockInicial: 10000, entradas: 5000, salidas: 2000, stockFinal: 13000, precio: 0.001, totalMonto: 13 }
            ],
            preparadosData: [
                { fecha: '2026-12-16', descripcion: 'Preparados', stockInicial: 100, entradas: 50, salidas: 10, stockFinal: 140, precio: 0.038, totalMonto: 5.32 }
            ],
            servicesData: [{ date: '2026-12-16', description: 'Rastra hábil', quantity: 1, unitPrice: 54, value: 54 }]
        };

        const dailyBuilt = buildDailyCutEmailTables(sampleDailyCut, { includeDetail: true });
        assert.equal(dailyBuilt.subject, 'Corte del día 16/12/2026 al día 22/12/2026');
        assert.doesNotMatch(dailyBuilt.subject, /Corte Diario/i);
        assert.match(dailyBuilt.html, /Almacenamiento Producto Congelado/);
        assert.match(dailyBuilt.html, /Almacenamiento Productos Preparados/);
        assert.match(dailyBuilt.html, /Rastra hábil/);

        const dailyXlsx = await generateDailyCutAttachmentFile(sampleDailyCut, 'xlsx');
        assert.ok(dailyXlsx.filename.endsWith('.xlsx'));
        assert.ok(dailyXlsx.contentBase64.length > 50);

        const dailyWord = await generateDailyCutAttachmentFile(sampleDailyCut, 'word');
        assert.ok(dailyWord.filename.endsWith('.doc'));
        assert.ok(dailyWord.contentBase64.length > 50);

        const sampleInsCut = {
            id: 'ic-nov',
            title: 'Corte para seguro mes de noviembre',
            customerName: 'AVICOLA SALVADOREÑA S.A. DE C.V.',
            warehouseName: 'ALMACENADORA LIL',
            cutoffDate: '2026-11-30',
            premiumRate: 0.10,
            rowsData: [
                { code: '33000410', material: 'MEDALLON F 2200 G', units: 2300, pounds: 9982.5, baskets: 0, insuredValue: 24956.25, premium: 24.96 }
            ]
        };
        const insBuilt = buildInsuranceCutEmailTables(sampleInsCut, { includeDetail: true });
        assert.match(insBuilt.html, /MEDALLON F 2200 G/);
        assert.match(insBuilt.html, /TOTAL CON IVA/);

        const insXlsx = await generateInsuranceCutAttachmentFile(sampleInsCut, 'xlsx');
        assert.ok(insXlsx.filename.endsWith('.xlsx'));
        assert.ok(insXlsx.contentBase64.length > 50);
    });

    it('Descarga adjuntos mayores a 5 MB vía getMessageAttachment / ruta binaria y previsualiza DOCX, XLSX, PDF y ZIP en el navegador', async () => {
        // 1. Verificar existencia de ruta GET /email/messages/:uid/attachments/:index
        const attLayer = getRouteLayer('/email/messages/:uid/attachments/:index', 'get');
        assert.ok(attLayer);
        assert.equal(
            resolveAttachmentMimeType('12 DICIEMBRE 24-12-26.docx', 'application/octet-stream'),
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        );

        // 2. Simular un adjunto .docx grande (6.2 MB > antiguo límite de 5 MB) en IMAP
        const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
        const docxZip = zipSync({
            '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types></Types>'),
            'word/_rels/document.xml.rels': strToU8(
                '<?xml version="1.0" encoding="UTF-8"?>' +
                '<Relationships><Relationship Id="rId5" Target="media/foto1.png" /></Relationships>'
            ),
            'word/media/foto1.png': new Uint8Array(tinyPng),
            'word/document.xml': strToU8(
                '<?xml version="1.0" encoding="UTF-8"?>' +
                '<w:document><w:body>' +
                '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:highlight w:val="yellow"/></w:rPr><w:t>INGRESO DE CONTENEDOR 6174</w:t></w:r></w:p>' +
                '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>33000410</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>MEDALLON F 2200 G</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
                '<w:p><w:r><w:drawing><a:blip r:embed="rId5"/></w:drawing></w:r></w:p>' +
                '</w:body></w:document>'
            ),
            // Relleno sin comprimir para superar 6 MB reales
            'word/media/padding.bin': new Uint8Array(6 * 1024 * 1024)
        }, { level: 0 });

        assert.ok(docxZip.byteLength > 6 * 1024 * 1024, 'El DOCX simulado debe superar 6 MB');

        const boundary = '----inv-large-att-boundary';
        const rawMimeParts = [
            Buffer.from([
                'From: almacenamiento@sipesv.com',
                'To: raul.sosa@sipesv.com',
                'Subject: INGRESO DE CONTENEDOR 6174',
                'MIME-Version: 1.0',
                `Content-Type: multipart/mixed; boundary="${boundary}"`,
                '',
                `--${boundary}`,
                'Content-Type: text/plain; charset="utf-8"',
                '',
                'Adjunto reporte Word mayor a 5 MB.',
                `--${boundary}`,
                'Content-Type: application/octet-stream; name="12 DICIEMBRE 24-12-26.docx"',
                'Content-Disposition: attachment; filename="12 DICIEMBRE 24-12-26.docx"',
                'Content-Transfer-Encoding: base64',
                '',
                ''
            ].join('\r\n'), 'utf8'),
            Buffer.from(Buffer.from(docxZip).toString('base64'), 'utf8'),
            Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
        ];
        const fullRawMessage = Buffer.concat(rawMimeParts);

        // parseRfc822Message omite contentBase64 inline en JSON pero conserva index y metadatos
        const parsedDetail = await parseRfc822Message(fullRawMessage);
        assert.equal(parsedDetail.attachments.length, 1);
        assert.equal(parsedDetail.attachments[0].index, 0);
        assert.equal(parsedDetail.attachments[0].contentBase64, null);
        assert.equal(parsedDetail.attachments[0].size, docxZip.byteLength);

        // getMessageAttachment recupera los bytes completos (> 6 MB) sin truncamiento
        class FakeLargeDownloadClient {
            async connect() {}
            async getMailboxLock() { return { release() {} }; }
            async download() {
                async function* gen() {
                    yield fullRawMessage;
                }
                return { content: gen() };
            }
            async logout() {}
        }

        const downloaded = await getMessageAttachment(
            {
                email: 'raul.sosa@sipesv.com',
                plainPassword: 'secret',
                imap_host: 'box5644.bluehost.com',
                imap_port: 993,
                imap_secure: true
            },
            'INBOX',
            501,
            0,
            {
                ImapFlow: FakeLargeDownloadClient,
                lookup: async () => [{ address: '93.184.216.34', family: 4 }]
            }
        );

        assert.ok(downloaded);
        assert.equal(downloaded.filename, '12 DICIEMBRE 24-12-26.docx');
        assert.equal(downloaded.size, docxZip.byteLength);
        assert.equal(downloaded.content.length, docxZip.byteLength);

        // 3. Clasificación de tipos de previsualización en navegador
        assert.equal(detectPreviewKind('reporte.pdf', 'application/octet-stream'), 'pdf');
        assert.equal(detectPreviewKind('12 DICIEMBRE 24-12-26.docx', ''), 'docx');
        assert.equal(detectPreviewKind('nota.doc', 'application/msword'), 'doc');
        assert.equal(detectPreviewKind('corte.xlsx', ''), 'spreadsheet');
        assert.equal(detectPreviewKind('dte.json', 'application/json'), 'json');
        assert.equal(detectPreviewKind('foto.png', 'image/png'), 'image');
        assert.equal(detectPreviewKind('respaldo.zip', 'application/zip'), 'zip');

        // 4. Renderizado en navegador del DOCX con resaltado amarillo, tabla e imagen embebida
        const renderedDocx = parseDocxBytesToHtml(downloaded.content, { useBlobUrls: false });
        assert.match(renderedDocx.html, /INGRESO DE CONTENEDOR 6174/);
        assert.match(renderedDocx.html, /background-color:\s*#ffff00/i);
        assert.match(renderedDocx.html, /<table/i);
        assert.match(renderedDocx.html, /MEDALLON F 2200 G/);
        assert.match(renderedDocx.html, /data:image\/png;base64,/);

        // 5. Renderizado de .doc HTML vs binario OLE2
        const htmlDoc = parseLegacyDocBytes(strToU8('<html><body><table><tr><td>Nota Word</td></tr></table></body></html>'));
        assert.equal(htmlDoc.mode, 'html');
        const oleDoc = parseLegacyDocBytes(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]));
        assert.equal(oleDoc.mode, 'ole_binary');

        // 6. Previsualización de Excel (.xlsx) y listado de .zip
        const sampleXlsx = await generateDailyCutAttachmentFile({
            title: 'Corte Prueba',
            startDate: '2026-12-01',
            endDate: '2026-12-05',
            congeladosData: [{ fecha: '2026-12-01', descripcion: 'Congelado', stockInicial: 100, entradas: 50, salidas: 20, stockFinal: 130, precio: 0.001, totalMonto: 0.13 }]
        }, 'xlsx');
        const sheetPreview = await parseSpreadsheetPreview(base64ToUint8Array(sampleXlsx.contentBase64));
        assert.ok(sheetPreview.sheets.length >= 1);
        assert.ok(sheetPreview.sheets[0].totalRows >= 2);

        const zipPreview = parseZipDirectoryPreview(docxZip);
        assert.ok(zipPreview.entries.some((e) => e.path === 'word/document.xml'));
    });

    it('ComposeEmailModal mantiene visible y seleccionable el selector de Movimientos y Cortes sin colapso flex', () => {
        const currentDir = path.dirname(fileURLToPath(import.meta.url));
        const rootDir = path.resolve(currentDir, '../..');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const cssSrc = fs.readFileSync(path.join(rootDir, 'src/index.css'), 'utf8');

        // 1. Protección global contra colapso flex-shrink en cuerpos de modales con scroll
        assert.match(cssSrc, /\.modal-scroll-body\s*>\s*\*\s*\{[\s\S]*flex-shrink:\s*0;/);

        // 2. Contraste legible de <option> y color-scheme en temas oscuros
        assert.match(cssSrc, /select option,\s*\r?\n\s*select optgroup\s*\{[\s\S]*background-color:\s*var\(--color-card\)/);
        assert.match(cssSrc, /\[data-theme="motion"\][\s\S]*color-scheme:\s*dark;/);

        // 3. El contenedor del selector de Movimientos/Cortes tiene flexShrink: 0 y NO usa overflow: 'hidden'
        const pickerBlockMatch = composeSrc.match(/Selector integrado de Datos[\s\S]{0,650}aria-expanded=\{showSystemPicker\}/);
        assert.ok(pickerBlockMatch, 'Debe existir el bloque del selector integrado de Movimientos y Cortes');
        assert.match(pickerBlockMatch[0], /flexShrink:\s*0/);
        assert.doesNotMatch(pickerBlockMatch[0], /overflow:\s*['"]hidden['"]/);

        // 4. Precarga bajo demanda de las 3 fuentes (Movimientos, Cortes Diarios y Cortes de Seguro) + guarda contra reinicio del modal
        assert.match(composeSrc, /fetchMovements/);
        assert.match(composeSrc, /fetchDailyCuts/);
        assert.match(composeSrc, /fetchInsuranceCuts/);
        assert.match(composeSrc, /lastInitKeyRef/);
        assert.match(composeSrc, /EMPTY_ATTACHMENTS/);
        assert.match(composeSrc, /aria-label="Seleccionar movimiento"/);
        assert.match(composeSrc, /aria-label="Seleccionar corte diario"/);
        assert.match(composeSrc, /aria-label="Seleccionar corte de seguro"/);

        // 5. Asunto dinámico al cambiar de día, movimiento, corte o tipo de archivo enviado
        assert.match(composeSrc, /buildDynamicComposeSubject/);
        assert.match(composeSrc, /formatUploadedFilesEmailSubject/);
        assert.match(composeSrc, /subjectIsAuto/);

        const subjCutA = buildDynamicComposeSubject({
            pickerSource: 'daily_cuts',
            dailyCut: { startDate: '2026-12-16', endDate: '2026-12-22', title: 'Corte 16/12/2026 al 22/12/2026' }
        });
        assert.equal(subjCutA, 'Corte del día 16/12/2026 al día 22/12/2026');

        const subjCutB = buildDynamicComposeSubject({
            pickerSource: 'daily_cuts',
            dailyCut: { startDate: '2026-12-09', endDate: '2026-12-15' }
        });
        assert.equal(subjCutB, 'Corte del día 09/12/2026 al día 15/12/2026');

        const subjMovOut = buildDynamicComposeSubject({
            pickerSource: 'movements',
            movementMode: 'single',
            movement: { type: 'out', date: '2026-12-18', equipment: 'TK-04', refType: 'Remisión', refNumber: '100-2631' }
        });
        assert.equal(subjMovOut, 'Salida del día 18/12/2026 — TK-04 · Remisión #100-2631');

        const subjMovRangeSameDay = buildDynamicComposeSubject({
            pickerSource: 'movements',
            movementMode: 'range',
            rangeCount: 4,
            startDate: '2026-12-18',
            endDate: '2026-12-18',
            typeFilter: 'out'
        });
        assert.equal(subjMovRangeSameDay, 'Salidas del día 18/12/2026 (4 registros)');

        const subjMovRangeMulti = formatMovementsListEmailSubject({
            count: 12,
            startDate: '2026-12-16',
            endDate: '2026-12-22',
            typeFilter: 'all'
        });
        assert.equal(subjMovRangeMulti, 'Movimientos del día 16/12/2026 al día 22/12/2026 (12 registros)');

        const subjInsurance = buildDynamicComposeSubject({
            pickerSource: 'insurance_cuts',
            insuranceCut: { cutoffDate: '2026-11-30', title: 'Corte Noviembre' }
        });
        assert.equal(subjInsurance, 'Corte de Seguro al día 30/11/2026');
        assert.equal(formatInsuranceCutEmailSubject({ cutoffDate: '2026-11-30' }), 'Corte de Seguro al día 30/11/2026');
        assert.equal(formatCutEmailSubject({ startDate: '2026-12-01', endDate: '2026-12-07' }), 'Corte del día 01/12/2026 al día 07/12/2026');
        assert.equal(formatSingleMovementEmailSubject({ type: 'in', date: '2026-12-24', equipment: '6174', refType: 'Comp.', refNumber: '362507' }), 'Entrada del día 24/12/2026 — 6174 · Comp. #362507');

        assert.equal(formatUploadedFilesEmailSubject([{ filename: 'Factura_Diciembre.pdf' }]), 'Envío de PDF: Factura_Diciembre');
        assert.equal(formatUploadedFilesEmailSubject([{ filename: 'Reporte.xlsx' }]), 'Envío de Excel: Reporte');
        assert.equal(
            formatUploadedFilesEmailSubject([{ filename: 'Nota.pdf' }, { filename: 'Cuadro.xlsx' }]),
            'Envío de 2 archivos (PDF, Excel): Nota'
        );
    });

    it('Sincronización de contactos desde Enviados y Recibidos prioriza somoscmi.com y sipesv.com y filtra basura/typos', async () => {
        assert.equal(isPriorityContactDomain('rafael.garcia@somoscmi.com'), true);
        assert.equal(isPriorityContactDomain('almacenamiento@sipesv.com'), true);
        assert.equal(isPriorityContactDomain('externo@gmail.com'), false);

        assert.equal(shouldIgnoreHarvestedContact('noreply@empresa.com'), true);
        assert.equal(shouldIgnoreHarvestedContact('1@somoscmi.com'), true);
        assert.equal(shouldIgnoreHarvestedContact('rafael.garcia@somoscmi.cpm'), true);
        assert.equal(shouldIgnoreHarvestedContact('almacenamiento@sipesv.com', 'almacenamiento@sipesv.com'), true);
        assert.equal(shouldIgnoreHarvestedContact('rafael.garcia@somoscmi.com', 'almacenamiento@sipesv.com'), false);

        assert.equal(inferContactCategory('rafael.garcia@somoscmi.com'), 'CMI');
        assert.equal(inferContactCategory('almacenamiento@sipesv.com'), 'SIPE');
        assert.equal(inferContactCategory('facturacion@sipesv.com'), 'Facturación');
        assert.equal(formatFallbackContactName('ernesto.contreras@somoscmi.com'), 'Ernesto Contreras');

        // Mock IMAP client con Enviados y Recibidos + typos/basura
        const mockSentMessages = [
            {
                envelope: {
                    from: [{ name: 'Cuarto Frio', address: 'almacenamiento@sipesv.com' }],
                    to: [
                        { name: 'Rafael Antonio Garcia', address: 'rafael.garcia@somoscmi.com' },
                        { name: 'jaime.vasquez', address: 'heernandez@somoscmi.com' },
                        { name: 'noreply', address: 'no-reply@automated.com' }
                    ],
                    cc: [
                        { name: 'Raul Sosa SIPE', address: 'raul.sosa@sipesv.com' },
                        { name: 'Cliente Externo', address: 'compras@externo.com' }
                    ]
                }
            }
        ];
        const mockInboxMessages = [
            {
                envelope: {
                    from: [{ name: 'Rafael Antonio Garcia', address: 'rafael.garcia@somoscmi.com' }],
                    to: [{ name: 'Almacenamiento', address: 'almacenamiento@sipesv.com' }],
                    cc: [{ name: 'Corina Sosah', address: 'corina.sosah@sipesv.com' }]
                }
            }
        ];
        class FakeImapSync {
            async connect() {}
            async logout() {}
            async list() {
                return [
                    { path: 'INBOX', specialUse: '\\Inbox' },
                    { path: 'INBOX.Sent', specialUse: '\\Sent' }
                ];
            }
            async getMailboxLock(folder) {
                this._folder = folder;
                this.mailbox = { exists: folder === 'INBOX.Sent' ? mockSentMessages.length : mockInboxMessages.length };
                return { release() {} };
            }
            async *fetch() {
                const list = this._folder === 'INBOX.Sent' ? mockSentMessages : mockInboxMessages;
                for (const m of list) yield m;
            }
        }

        const scan = await syncContactsFromMailbox(
            {
                email: 'almacenamiento@sipesv.com',
                decryptedPassword: 'secret',
                imap_host: 'mail.example.com',
                imap_port: 993
            },
            { sentLimit: 50, inboxLimit: 50, includePrioritySearch: false },
            {
                ImapFlow: FakeImapSync,
                lookup: async () => [{ address: '93.184.216.34', family: 4 }]
            }
        );

        const emails = scan.harvested.map((c) => c.email);
        assert.ok(emails.includes('rafael.garcia@somoscmi.com'));
        assert.ok(emails.includes('raul.sosa@sipesv.com'));
        assert.ok(emails.includes('corina.sosah@sipesv.com'));
        assert.ok(emails.includes('compras@externo.com'));
        assert.ok(!emails.includes('almacenamiento@sipesv.com'));
        assert.ok(!emails.includes('heernandez@somoscmi.com'));
        assert.ok(!emails.includes('no-reply@automated.com'));

        const merged = mergeHarvestedContacts(
            [{ id: 'manual-1', name: 'Manual Cliente', email: 'manual@externo.com', category: 'Cliente' }],
            scan.harvested,
            { ownEmail: 'almacenamiento@sipesv.com' }
        );
        // Los primeros deben ser dominios prioritarios (somoscmi.com / sipesv.com)
        assert.equal(isPriorityContactDomain(merged.contacts[0].email), true);
        assert.ok(merged.contacts.some((c) => c.email === 'manual@externo.com'));

        // Frontend priority sorting y ruta /email/contacts/sync registrada
        const sortedFront = sortContactsByPriority([
            { email: 'z@externo.com', name: 'Externo' },
            { email: 'a@somoscmi.com', name: 'CMI' },
            { email: 'b@sipesv.com', name: 'SIPE' }
        ]);
        assert.equal(sortedFront[0].email, 'a@somoscmi.com');
        assert.equal(sortedFront[1].email, 'b@sipesv.com');
        assert.equal(sortedFront[2].email, 'z@externo.com');

        const syncRouteLayer = getRouteLayer('/email/contacts/sync', 'post');
        assert.ok(syncRouteLayer);

        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const settingsPanelSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailSettingsPanel.jsx'), 'utf8');
        assert.match(settingsPanelSrc, /\/api\/email\/contacts\/sync/);
        assert.match(settingsPanelSrc, /@somoscmi\.com/);
        assert.match(settingsPanelSrc, /@sipesv\.com/);
    });

    it('Mejoras visuales y funcionales estilo Constructia: avatares, fechas relativas, ordenamiento, pestañas rápidas, editor y compose', () => {
        // 1. Avatares con iniciales y color determinista
        const av1 = getEmailAvatarMeta({ name: 'Corina Sosa', address: 'corina.sosah@sipesv.com' });
        const av2 = getEmailAvatarMeta({ name: 'Corina Sosa', address: 'corina.sosah@sipesv.com' });
        assert.equal(av1.initials, 'CS');
        assert.equal(av1.bg, av2.bg);
        assert.equal(getEmailAvatarMeta('Para: Almacenamiento <almacenamiento@sipesv.com>').initials, 'AL');
        assert.equal(getEmailAvatarMeta({ name: '', address: 'admin@constructia.build' }).initials, 'AD');

        // 2. Fechas relativas compactas
        const refNow = new Date(2026, 11, 29, 14, 30, 0);
        const todayIso = new Date(2026, 11, 29, 9, 15, 0).toISOString();
        const yesterdayIso = new Date(2026, 11, 28, 18, 0, 0).toISOString();
        const sameYearIso = new Date(2026, 10, 5, 12, 0, 0).toISOString();
        const prevYearIso = new Date(2025, 4, 14, 12, 0, 0).toISOString();
        assert.match(formatRelativeEmailDate(todayIso, refNow), /\d{1,2}:\d{2}/);
        assert.equal(formatRelativeEmailDate(yesterdayIso, refNow), 'Ayer');
        assert.equal(formatRelativeEmailDate(sameYearIso, refNow), '05 nov');
        assert.equal(formatRelativeEmailDate(prevYearIso, refNow), '14/05/25');

        // 3. Ordenamiento inmutable de mensajes
        const sampleMsgs = [
            { uid: 1, date: '2026-12-20T10:00:00Z', isSeen: true, size: 1000, subject: 'Zeta', from: { name: 'Carlos', address: 'c@x.com' } },
            { uid: 2, date: '2026-12-25T10:00:00Z', isSeen: false, size: 500, subject: 'Alfa', from: { name: 'Ana', address: 'a@x.com' } },
            { uid: 3, date: '2026-12-22T10:00:00Z', isSeen: true, size: 9000, subject: 'Medio', from: { name: 'Beto', address: 'b@x.com' } }
        ];
        assert.deepEqual(sortEmailMessages(sampleMsgs, 'date_desc').map((m) => m.uid), [2, 3, 1]);
        assert.deepEqual(sortEmailMessages(sampleMsgs, 'date_asc').map((m) => m.uid), [1, 3, 2]);
        assert.deepEqual(sortEmailMessages(sampleMsgs, 'unread_first').map((m) => m.uid), [2, 3, 1]);
        assert.deepEqual(sortEmailMessages(sampleMsgs, 'sender_asc').map((m) => m.uid), [2, 3, 1]);
        assert.deepEqual(sortEmailMessages(sampleMsgs, 'subject_asc').map((m) => m.uid), [2, 3, 1]);
        assert.deepEqual(sortEmailMessages(sampleMsgs, 'size_desc').map((m) => m.uid), [3, 1, 2]);
        assert.deepEqual(sampleMsgs.map((m) => m.uid), [1, 2, 3]);

        // 4. Pestañas rápidas de carpetas IMAP
        const quickTabs = getQuickMailboxTabs([
            { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen: 4 },
            { path: 'INBOX.Sent', name: 'Sent', specialUse: '\\Sent', unseen: 0 },
            { path: 'INBOX.Drafts', name: 'Drafts', specialUse: '\\Drafts', unseen: 1 },
            { path: 'INBOX.Trash', name: 'Trash', specialUse: '\\Trash', unseen: 0 }
        ]);
        assert.deepEqual(quickTabs.map((t) => `${t.kind}:${t.label}:${t.unseen}`), [
            'inbox:Recibidos:4',
            'sent:Enviados:0',
            'drafts:Borradores:1',
            'trash:Papelera:0'
        ]);

        // 5. Verificación estructural de la nueva UX en Compose, RichEmailEditor y EmailClient
        const currentDir = path.dirname(fileURLToPath(import.meta.url));
        const rootDir = path.resolve(currentDir, '../..');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const editorSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/RichEmailEditor.jsx'), 'utf8');
        const clientSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailClient.jsx'), 'utf8');

        assert.match(composeSrc, /email-compose-accent-header/);
        assert.match(composeSrc, /handleManualSaveDraft/);
        assert.match(composeSrc, /email-compose-overflow-menu/);
        assert.match(composeSrc, /email-compose-bottom-bar/);
        assert.match(editorSrc, /SPECIAL_SYMBOLS/);
        assert.match(editorSrc, /rich-email-table-grid/);
        assert.match(editorSrc, /rich-email-source-textarea/);
        assert.match(editorSrc, /rich-email-plain-textarea/);
        assert.match(clientSrc, /email-folder-pills/);
        assert.match(clientSrc, /email-list-subheader/);
        assert.match(clientSrc, /email-fab-compose/);
        assert.match(clientSrc, /email-empty-reader/);
        assert.match(clientSrc, /email-reader-sender-card/);
    });

    it('Mitigaciones de errores en Correo: borradores con imágenes grandes/cuota, casos extremos, Escape aislado y guardias anti-carrera', () => {
        // 1. Casos extremos de getEmailAvatarMeta y getQuickMailboxTabs
        assert.equal(getEmailAvatarMeta(null).initials, '?');
        assert.equal(getEmailAvatarMeta(undefined).initials, '?');
        assert.equal(getEmailAvatarMeta('---').initials, '?');
        assert.equal(getEmailAvatarMeta('🚀 Equipo').initials, 'EQ');

        const spanishTabs = getQuickMailboxTabs([
            { path: 'Bandeja de entrada', name: 'Bandeja de entrada', unseen: -3 },
            { path: 'Elementos enviados', name: 'Elementos enviados', unseen: 0 },
            { path: 'Elementos eliminados', name: 'Elementos eliminados', unseen: 2 }
        ]);
        assert.deepEqual(spanishTabs.map((t) => `${t.kind}:${t.unseen}`), [
            'inbox:0',
            'sent:0',
            'trash:2'
        ]);

        // 2. saveEmailDraftDetailed protege contra truncamiento mid-HTML de imágenes grandes y QuotaExceededError
        const originalLS = globalThis.localStorage;
        try {
            const store = new Map();
            globalThis.localStorage = {
                getItem: (k) => (store.has(k) ? store.get(k) : null),
                setItem: (k, v) => { store.set(k, String(v)); },
                removeItem: (k) => { store.delete(k); }
            };

            assert.equal(saveEmailDraftDetailed('u1', { to: '', subject: '', bodyHtml: '<p></p>' }).reason, 'empty');

            const hugeImg = `<p>Hola mundo</p><img src="data:image/png;base64,${'A'.repeat(260000)}" alt="big" /><p>Fin</p>`;
            const savedHuge = saveEmailDraftDetailed('u1', { to: 'a@b.com', subject: 'Prueba', bodyHtml: hugeImg });
            assert.equal(savedHuge.ok, true);
            const restored = loadEmailDraft('u1');
            assert.ok(restored);
            assert.match(restored.bodyHtml, /Hola mundo/);
            assert.match(restored.bodyHtml, /omitida en borrador local/);
            assert.equal(restored.bodyHtml.includes('data:image/png'), false);
            clearEmailDraft('u1');

            globalThis.localStorage = {
                getItem: () => null,
                setItem: () => {
                    const err = new Error('QuotaExceeded');
                    err.name = 'QuotaExceededError';
                    throw err;
                },
                removeItem: () => {}
            };
            const quotaRes = saveEmailDraftDetailed('u1', { to: 'a@b.com', subject: 'Test', bodyHtml: '<p>Hola</p>' });
            assert.equal(quotaRes.ok, false);
            assert.equal(quotaRes.reason, 'quota');
        } finally {
            globalThis.localStorage = originalLS;
        }

        // 3. Guardias estructurales de resiliencia y prevención de carreras/cierres accidentales
        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const editorSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/RichEmailEditor.jsx'), 'utf8');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const previewSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailAttachmentPreviewModal.jsx'), 'utf8');
        const configModalSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailConfigModal.jsx'), 'utf8');
        const clientSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailClient.jsx'), 'utf8');

        assert.match(editorSrc, /plainDirtyRef/);
        assert.match(editorSrc, /sourceTextareaRef/);
        assert.match(editorSrc, /plainTextareaRef/);
        assert.match(composeSrc, /backdropMouseDownRef/);
        assert.match(composeSrc, /requestSafeClose/);
        assert.match(composeSrc, /saveEmailDraftDetailed/);
        assert.match(composeSrc, /navigator\.onLine === false/);
        assert.match(sendDocSrc, /backdropMouseDownRef/);
        assert.match(previewSrc, /data-email-preview-modal="true"/);
        assert.match(previewSrc, /stopImmediatePropagation/);
        assert.match(configModalSrc, /data-email-config-modal="true"/);
        assert.match(clientSrc, /inboxError/);
        assert.match(clientSrc, /adjustMailboxUnseen/);
        assert.match(clientSrc, /flagBusyRef/);
        assert.match(clientSrc, /kbdNavTimerRef/);
        assert.match(clientSrc, /visibleSelectedUids/);
        assert.match(clientSrc, /document\.querySelector\('\.modal-overlay'\)/);
    });

    it('Notificaciones Push de Correo: detección IMAP ligera (checkNewInboxMessages), alertas de correo no enviado, SW y payloads', async () => {
        // 1. Preferencias de push y escritorio normalizadas con validación estricta de intervalos (incl. 30 s = 0.5)
        const prefsDefault = normalizeUserEmailPreferences({});
        assert.equal(prefsDefault.pushNotifyIncoming, true);
        assert.equal(prefsDefault.pushNotifyFailed, true);
        assert.equal(prefsDefault.pushSoundEnabled, true);
        assert.equal(prefsDefault.pushCheckIntervalMinutes, 1);

        const prefsFast = normalizeUserEmailPreferences({
            pushSoundEnabled: false,
            pushCheckIntervalMinutes: 0.5
        });
        assert.equal(prefsFast.pushSoundEnabled, false);
        assert.equal(prefsFast.pushCheckIntervalMinutes, 0.5);

        const prefsInvalid = normalizeUserEmailPreferences({
            pushNotifyIncoming: false,
            pushNotifyFailed: true,
            pushCheckIntervalMinutes: 999
        });
        assert.equal(prefsInvalid.pushNotifyIncoming, false);
        assert.equal(prefsInvalid.pushNotifyFailed, true);
        assert.equal(prefsInvalid.pushCheckIntervalMinutes, 1);

        // 2. checkNewInboxMessages: línea base inicial no dispara alertas viejas, fast-path sin FETCH y filtro estricto uid > sinceUid
        const baseCfg = {
            email: 'ops@sipesv.com',
            plainPassword: 'secret',
            imap_host: 'box5644.bluehost.com',
            imap_port: 993,
            imap_secure: true
        };
        let fetchCalls = 0;
        class FakePushImap {
            constructor() {
                this.mailbox = { exists: 5, uidNext: 105 };
            }
            async connect() {}
            async status() { return { unseen: 2 }; }
            async getMailboxLock() { return { release() {} }; }
            async *fetch() {
                fetchCalls += 1;
                // Simular RFC 3501 devolviendo el último antiguo (102) + uno leído (103) + uno nuevo no leído (104)
                yield {
                    uid: 102,
                    envelope: { subject: 'Antiguo ya visto', from: [{ name: 'Viejo', address: 'v@x.com' }], date: '2026-12-28T10:00:00Z' },
                    flags: new Set()
                };
                yield {
                    uid: 103,
                    envelope: { subject: 'Leído en otro equipo', from: [{ name: 'Otro', address: 'o@x.com' }], date: '2026-12-29T09:00:00Z' },
                    flags: new Set(['\\Seen'])
                };
                yield {
                    uid: 104,
                    envelope: { subject: 'Nuevo Contenedor 9001', from: [{ name: 'Cliente CMI', address: 'cmi@somoscmi.com' }], date: '2026-12-29T10:00:00Z' },
                    flags: new Set(),
                    bodyStructure: { disposition: 'attachment' }
                };
            }
            async logout() {}
        }

        const deps = {
            ImapFlow: FakePushImap,
            lookup: async () => [{ address: '93.184.216.34', family: 4 }]
        };

        // 2a. Línea base (sinceUid: 0) -> no dispara alertas ni hace fetch porque uidNext = 105
        const initRes = await checkNewInboxMessages(baseCfg, { sinceUid: 0 }, deps);
        assert.equal(initRes.initialized, true);
        assert.equal(initRes.latestUid, 104);
        assert.equal(initRes.newMessages.length, 0);
        assert.equal(fetchCalls, 0);

        // 2b. Fast-path cuando uidNext <= sinceUid + 1 -> 0 llamadas a fetch
        const fastRes = await checkNewInboxMessages(baseCfg, { sinceUid: 104 }, deps);
        assert.equal(fastRes.newMessages.length, 0);
        assert.equal(fetchCalls, 0);

        // 2c. Con sinceUid: 102 -> solo devuelve UID 104 (nuevo y no leído)
        const newRes = await checkNewInboxMessages(baseCfg, { sinceUid: 102 }, deps);
        assert.equal(fetchCalls, 1);
        assert.equal(newRes.latestUid, 104);
        assert.equal(newRes.newMessages.length, 1);
        assert.equal(newRes.newMessages[0].uid, 104);
        assert.equal(newRes.newMessages[0].subject, 'Nuevo Contenedor 9001');
        assert.equal(newRes.newMessages[0].hasAttachments, true);

        // 3. Ruta GET /email/notifications/check y notificación persistente en tabla notifications ante error SMTP
        const checkLayer = getRouteLayer('/email/notifications/check', 'get');
        const checkHandler = checkLayer.route.stack.at(-1).handle;
        const originalQuery = pool.query;
        try {
            pool.query = async (sql) => {
                if (sql.includes('FROM user_email_accounts')) return [[]];
                return [[]];
            };
            const resUnconf = createMockRes();
            await checkHandler({ user: { id: 7, role: 'admin' }, query: {} }, resUnconf);
            assert.equal(resUnconf.state.status, 200);
            assert.equal(resUnconf.state.body.configured, false);

            // Verificar que fallo SMTP en POST /email/send inserta en email_send_history y en notifications (danger)
            const sendHandler = getRouteLayer('/email/send', 'post').route.stack.at(-1).handle;
            const insertedNotifs = [];
            const insertedFails = [];
            pool.query = async (sql, params) => {
                if (sql.includes('FROM user_email_accounts')) {
                    return [[{
                        id: 'acc-7',
                        userId: 7,
                        email: 'ops@sipesv.com',
                        password: encryptPassword('secret'),
                        imap_host: 'box5644.bluehost.com',
                        smtp_host: 'nonexistent-invalid-host-for-test.invalid',
                        smtp_port: 465,
                        smtp_secure: 1
                    }]];
                }
                if (sql.includes('INSERT INTO email_send_history')) {
                    insertedFails.push(params);
                    return [{ affectedRows: 1 }];
                }
                if (sql.includes('INSERT INTO notifications')) {
                    insertedNotifs.push(params);
                    return [{ affectedRows: 1 }];
                }
                return [[]];
            };
            const resFailSend = createMockRes();
            await sendHandler(
                {
                    user: { id: 7, username: 'op7', role: 'admin' },
                    body: { to: 'destino@empresa.com', subject: 'Corte Fallido', text: 'Contenido' }
                },
                resFailSend
            );
            assert.ok(resFailSend.state.status >= 400);
            // Si el DNS falla con error de red (500), registra tanto historial FAILED como notificación danger
            if (resFailSend.state.status >= 500) {
                assert.equal(insertedFails.length, 1);
                assert.equal(insertedNotifs.length, 1);
                assert.equal(insertedNotifs[0][4], 'danger');
                assert.match(insertedNotifs[0][2], /Correo no enviado/);
            }
        } finally {
            pool.query = originalQuery;
        }

        // 4. Payloads y estado deduplicado de emailPushNotifications.js + Service Worker push/notificationclick
        const singlePayload = buildIncomingEmailNotificationPayload([
            { uid: 104, subject: '<b>Factura</b>\n#123', from: { name: 'Cliente CMI', address: 'cmi@somoscmi.com' }, hasAttachments: true }
        ], 'ops@sipesv.com');
        assert.equal(singlePayload.title, 'Nuevo correo de Cliente CMI');
        assert.match(singlePayload.body, /Factura #123/);
        assert.equal(singlePayload.data.tab, 'inbox');
        assert.equal(singlePayload.data.uid, 104);

        const batchPayload = buildIncomingEmailNotificationPayload([
            { uid: 105, subject: 'Segundo', from: { name: 'Ana', address: 'a@x.com' } },
            { uid: 104, subject: 'Primero', from: { name: 'Beto', address: 'b@x.com' } }
        ], 'ops@sipesv.com');
        assert.match(batchPayload.title, /2 correos nuevos/);

        const failPayload = buildFailedEmailNotificationPayload({
            to: 'cliente@empresa.com',
            subject: 'Corte Diario',
            error: 'SMTP timeout',
            historyId: 'h-99'
        });
        assert.equal(failPayload.title, 'Correo no enviado');
        assert.equal(failPayload.requireInteraction, true);
        assert.equal(failPayload.data.tab, 'history');
        assert.match(failPayload.body, /SMTP timeout/);

        // Simular entorno escritorio (new window.Notification nativo) + respaldo móvil/Android (Service Worker) + badge de escritorio
        const origWindow = globalThis.window;
        const origNavigator = globalThis.navigator;
        const origDocument = globalThis.document;
        const origLS = globalThis.localStorage;
        try {
            const store = new Map();
            const desktopShown = [];
            const swShown = [];
            let appBadgeValue = null;
            globalThis.localStorage = {
                getItem: (k) => (store.has(k) ? store.get(k) : null),
                setItem: (k, v) => { store.set(k, String(v)); },
                removeItem: (k) => { store.delete(k); }
            };
            globalThis.document = { title: 'Inventario Corporativo' };

            function FakeDesktopNotification(title, opts) {
                desktopShown.push({ title, opts });
                this.close = () => {};
            }
            FakeDesktopNotification.permission = 'granted';

            globalThis.window = {
                Notification: FakeDesktopNotification,
                dispatchEvent: () => {},
                focus: () => {}
            };
            Object.defineProperty(globalThis, 'navigator', {
                configurable: true,
                value: {
                    setAppBadge: async (n) => { appBadgeValue = n; },
                    clearAppBadge: async () => { appBadgeValue = 0; },
                    serviceWorker: {
                        getRegistration: async () => ({
                            showNotification: async (title, opts) => { swShown.push({ title, opts }); }
                        })
                    }
                }
            });

            // 4a. Canal nativo de Escritorio (Windows/macOS) con icono PNG 192x192
            const desktopRes = await showSystemPushNotification(singlePayload);
            assert.equal(desktopRes.shown, true);
            assert.equal(desktopRes.via, 'desktop-notification');
            assert.equal(desktopShown.length, 1);
            assert.equal(desktopShown[0].opts.icon, '/pwa-icon-192.png');
            assert.equal(desktopShown[0].opts.silent, false);

            // 4b. Respaldo Service Worker cuando el constructor lanza TypeError (ej. Android Chrome / PWA móvil)
            function ThrowingMobileNotification() {
                throw new TypeError('Illegal constructor');
            }
            ThrowingMobileNotification.permission = 'granted';
            globalThis.window.Notification = ThrowingMobileNotification;

            const swRes = await showSystemPushNotification(singlePayload);
            assert.equal(swRes.shown, true);
            assert.equal(swRes.via, 'service-worker');
            assert.equal(swShown.length, 1);
            assert.equal(swShown[0].opts.icon, '/pwa-icon-192.png');

            // 4c. Badge de pestaña y barra de tareas
            updateUnreadDesktopBadge(4);
            assert.equal(globalThis.document.title, '(4) Inventario Corporativo');
            assert.equal(appBadgeValue, 4);
            updateUnreadDesktopBadge(0);
            assert.equal(globalThis.document.title, 'Inventario Corporativo');
            assert.equal(appBadgeValue, 0);

            // 4d. Deduplicación de correo fallido
            globalThis.window.Notification = FakeDesktopNotification;
            const failPush = await notifyEmailSendFailed({
                to: 'cliente@empresa.com',
                subject: 'Corte',
                error: 'Sin conexión',
                userId: 7,
                email: 'ops@sipesv.com',
                historyId: 'fail-77',
                enabled: true,
                playSound: false
            });
            assert.equal(failPush.shown, true);
            const pushState = loadEmailPushState(7, 'ops@sipesv.com');
            assert.ok(pushState.notifiedFailedIds.includes('fail-77'));
            saveEmailPushState(7, 'ops@sipesv.com', { lastSeenUid: 104 });
            assert.equal(loadEmailPushState(7, 'ops@sipesv.com').lastSeenUid, 104);
        } finally {
            globalThis.window = origWindow;
            globalThis.document = origDocument;
            Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator });
            globalThis.localStorage = origLS;
        }

        // 5. Verificar icono PNG real para Windows, corrección UNIX_TIMESTAMP, SW y montaje en UI
        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const swSrc = fs.readFileSync(path.join(rootDir, 'public/sw.js'), 'utf8');
        const appSrc = fs.readFileSync(path.join(rootDir, 'src/App.jsx'), 'utf8');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const emailRouteSrc = fs.readFileSync(path.join(rootDir, 'server/routes/email.js'), 'utf8');
        const pngIconBuf = fs.readFileSync(path.join(rootDir, 'public/pwa-icon-192.png'));

        assert.equal(pngIconBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'pwa-icon-192.png debe ser un PNG válido para Windows Toast');
        assert.match(emailRouteSrc, /UNIX_TIMESTAMP\(created_at\)/);
        assert.match(swSrc, /addEventListener\('push'/);
        assert.match(swSrc, /addEventListener\('notificationclick'/);
        assert.match(swSrc, /EMAIL_NOTIFICATION_CLICK/);
        assert.match(swSrc, /pwa-icon-192\.png/);
        assert.match(appSrc, /EmailPushWatcher/);
        assert.match(composeSrc, /notifyEmailSendFailed/);
        assert.match(sendDocSrc, /notifyEmailSendFailed/);
    });

    it('Auditoría de Seguridad y Correcciones: anti-XSS SVG/MIME, CSP en visor/lector, dedupe historyId, SW allowlist y limpieza de badge', async () => {
        // 1. POST /email/messages/bulk rechaza peticiones sin req.user con 401
        const bulkLayer = getRouteLayer('/email/messages/bulk', 'post');
        const bulkHandler = bulkLayer.route.stack.at(-1).handle;
        const resNoUser = createMockRes();
        await bulkHandler({ body: { action: 'delete', uids: [1] } }, resNoUser);
        assert.equal(resNoUser.state.status, 401);

        // 2. POST /email/contacts/sync aplica rate limiter dedicado (middleware stack > 2)
        const syncContactsLayer = getRouteLayer('/email/contacts/sync', 'post');
        assert.ok(syncContactsLayer.route.stack.length >= 3, 'contacts/sync debe incluir rate limiter dedicado');

        // 3. updateUnreadDesktopBadge no duplica prefijos aunque cambie document.title dinámicamente
        const origDocument = globalThis.document;
        try {
            globalThis.document = { title: '(2) Bandeja de Entrada' };
            updateUnreadDesktopBadge(5);
            assert.equal(globalThis.document.title, '(5) Bandeja de Entrada');
            updateUnreadDesktopBadge(0);
            assert.equal(globalThis.document.title, 'Bandeja de Entrada');
        } finally {
            globalThis.document = origDocument;
        }

        // 4. Verificaciones de endurecimiento de seguridad y correcciones en código fuente
        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const previewSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailAttachmentPreviewModal.jsx'), 'utf8');
        const clientSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailClient.jsx'), 'utf8');
        const watcherSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailPushWatcher.jsx'), 'utf8');
        const swSrc = fs.readFileSync(path.join(rootDir, 'public/sw.js'), 'utf8');
        const emailRouteSrc = fs.readFileSync(path.join(rootDir, 'server/routes/email.js'), 'utf8');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const notifCenterSrc = fs.readFileSync(path.join(rootDir, 'src/components/Security/Notifications/NotificationCenter.jsx'), 'utf8');

        // Anti-XSS SVG disfrazado como .png + CSP en pestañas generadas
        assert.match(previewSrc, /SAFE_TAB_RASTER_IMAGE_MIMES/);
        assert.match(previewSrc, /isSafeRasterImageForTab/);
        assert.match(previewSrc, /PREVIEW_TAB_CSP_META/);
        assert.match(previewSrc, /Content-Security-Policy/);

        // CSP de defensa en profundidad + skipOptimisticUnseen en EmailClient
        assert.match(clientSrc, /Content-Security-Policy/);
        assert.match(clientSrc, /skipOptimisticUnseen/);
        assert.match(clientSrc, /email:push-permission-changed/);

        // Deduplicación real con historyId en backend y modales de envío
        assert.match(emailRouteSrc, /failedHistoryId/);
        assert.match(emailRouteSrc, /minAllowedEpochSec/);
        assert.match(emailRouteSrc, /emailContactsSyncLimiter/);
        assert.match(composeSrc, /historyId:\s*data\.historyId/);
        assert.match(sendDocSrc, /historyId:\s*data\.historyId/);

        // SW: rutas de iconos restringidas a mismo origen + allowlist estricta de tab/uid
        assert.match(swSrc, /sanitizeSameOriginAssetPath/);
        assert.match(swSrc, /rawPayload\.tab === 'history' \? 'history' : 'inbox'/);
        assert.match(swSrc, /&uid=\$\{safeUid\}/);

        // EmailPushWatcher: anti-fuga de intervalos (scheduleSeq), deep-link uid y limpieza de badge al salir
        assert.match(watcherSrc, /scheduleSeq/);
        assert.match(watcherSrc, /params\.delete\('uid'\)/);
        assert.match(watcherSrc, /updateUnreadDesktopBadge\(0\)/);
        assert.match(notifCenterSrc, /notifyEmailConfigUpdated/);
    });

    it('Modales de correo limpian el overlay de arrastre (Suelta aquí tus archivos) aunque el drop ocurra dentro del editor o dropzone hijo', () => {
        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const editorSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/RichEmailEditor.jsx'), 'utf8');
        const attachBoxSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailAttachmentsBox.jsx'), 'utf8');

        for (const [name, src] of [
            ['ComposeEmailModal', composeSrc],
            ['SendDocumentEmailModal', sendDocSrc]
        ]) {
            assert.match(src, /onDropCapture=\{\(\)\s*=>\s*setIsModalDragging\(false\)\}/, `${name} debe limpiar isModalDragging en fase de captura antes del stopPropagation de hijos`);
            assert.match(src, /onDragEndCapture=\{\(\)\s*=>\s*setIsModalDragging\(false\)\}/, `${name} debe limpiar isModalDragging en dragend`);
            assert.match(src, /window\.addEventListener\('drop',\s*clearDrag,\s*true\)/, `${name} debe registrar limpieza global de drop en captura`);
            assert.match(src, /window\.addEventListener\('dragend',\s*clearDrag,\s*true\)/, `${name} debe registrar limpieza global de dragend`);
        }

        // Verificar que los manejadores de añadir archivos también apaguen el overlay
        assert.match(composeSrc, /const handleAddFiles = useCallback\(async \(fileList\) => \{\s*setIsModalDragging\(false\);/);
        assert.match(sendDocSrc, /const handleAddExtraFiles = useCallback\(async \(fileList\) => \{\s*setIsModalDragging\(false\);/);

        // Verificar que handleDragLeave en editor y dropzone no detenga la propagación hacia el modal padre
        const editorDragLeave = editorSrc.match(/const handleDragLeave = \(e\) => \{[\s\S]*?\};/);
        assert.ok(editorDragLeave, 'RichEmailEditor debe definir handleDragLeave');
        assert.doesNotMatch(editorDragLeave[0], /stopPropagation\(\)/, 'RichEmailEditor.handleDragLeave no debe bloquear el burbujeo de dragleave hacia el modal');

        const boxDragLeave = attachBoxSrc.match(/const handleDragLeave = \(e\) => \{[\s\S]*?\};/);
        assert.ok(boxDragLeave, 'EmailAttachmentsBox debe definir handleDragLeave');
        assert.doesNotMatch(boxDragLeave[0], /stopPropagation\(\)/, 'EmailAttachmentsBox.handleDragLeave no debe bloquear el burbujeo de dragleave hacia el modal');
    });

    it('Copiloto IA (emailAiService + /api/email/ai/assist): modos, sanitización XSS, fallback Gemini, RBAC y UI', async () => {
        // 1. Sanitización de claves y selección de modelos actuales (sin modelos legacy 1.5/2.0/2.5)
        assert.equal(sanitizeGeminiApiKey('your_gemini_api_key_here'), null);
        assert.equal(sanitizeGeminiApiKey('tu_api_key_aqui'), null);
        assert.equal(sanitizeGeminiApiKey('short'), null);
        assert.equal(sanitizeGeminiApiKey('GEMINI_API_KEY="AIzaSyDemoKey1234567890"'), 'AIzaSyDemoKey1234567890');

        assert.ok(DEFAULT_GEMINI_MODELS.includes('gemini-helium'));
        assert.equal(DEFAULT_GEMINI_MODELS.some((m) => /^gemini-(?:1\.5|2\.0|2\.5)-/i.test(m)), false);
        assert.deepEqual(resolveGeminiModels({ GEMINI_MODEL: 'gemini-2.5-flash' }), DEFAULT_GEMINI_MODELS);
        assert.equal(resolveGeminiModels({ GEMINI_MODEL: 'gemini-4-neon' })[0], 'gemini-4-neon');

        assert.equal(parseGeminiRetryDelayMs({ status: 429, message: 'retryDelay:"120s"' }), 120000);
        assert.equal(parseGeminiRetryDelayMs({ status: 429, message: 'Please retry in 2m30s' }), 150000);
        assert.equal(parseGeminiRetryDelayMs({ status: 400, message: 'Bad Request' }), 0);

        // 2. Fallback entre modelos en Interactions API con store: false y JSON schema
        const attemptedModels = [];
        let capturedPayload = null;
        const fbRes = await generateWithGeminiFallback(
            {
                contents: '<datos_correo>Hola</datos_correo>',
                systemInstruction: 'Responde en JSON',
                responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
                models: ['gemini-helium', 'gemini-3.5-flash-lite']
            },
            {
                apiKeys: ['AIzaSyFakeTestKey1234567890'],
                createClient: () => ({
                    interactions: {
                        async create(payload) {
                            attemptedModels.push(payload.model);
                            capturedPayload = payload;
                            if (payload.model === 'gemini-helium') {
                                const err = new Error('RESOURCE_EXHAUSTED 429');
                                err.status = 429;
                                throw err;
                            }
                            return { output_text: '{"ok":true}' };
                        }
                    }
                })
            }
        );
        assert.deepEqual(attemptedModels, ['gemini-helium', 'gemini-3.5-flash-lite']);
        assert.equal(fbRes.modelUsed, 'gemini-3.5-flash-lite');
        assert.equal(capturedPayload.store, false);
        assert.equal(capturedPayload.response_format.mime_type, 'application/json');

        // 3. Modos del Copiloto IA: draft (sanitizando XSS), improve, summarize y reply_suggestions
        assert.deepEqual(Array.from(ALLOWED_MODES).sort(), ['draft', 'improve', 'reply_suggestions', 'summarize']);

        const draftRes = await runEmailAiAssist(
            { mode: 'draft', prompt: 'Solicitar confirmación de corte diario', tone: 'formal', to: 'cliente@somoscmi.com' },
            {
                generateWithGeminiFallback: async () => ({
                    modelUsed: 'gemini-helium',
                    text: JSON.stringify({
                        subject: 'Confirmación de Corte Diario',
                        bodyText: 'Estimados, solicitamos confirmación del corte.',
                        bodyHtml: '<p>Estimados, solicitamos confirmación.</p><script>alert(1)</script><img src="x" onerror="alert(2)">'
                    })
                })
            }
        );
        assert.equal(draftRes.mode, 'draft');
        assert.equal(draftRes.subject, 'Confirmación de Corte Diario');
        assert.equal(/<script|onerror=/i.test(draftRes.bodyHtml), false, 'El HTML generado por IA debe sanitizarse contra XSS');

        const improveRes = await runEmailAiAssist(
            { mode: 'improve', subject: 'corte', body: '<p>adjunto corte favor revisar</p>', tone: 'ejecutivo' },
            {
                generateWithGeminiFallback: async () => ({
                    modelUsed: 'gemini-helium',
                    text: JSON.stringify({
                        subject: 'Corte Diario para revisión',
                        bodyText: 'Adjunto el corte diario para su amable revisión.',
                        bodyHtml: '<p>Adjunto el corte diario para su amable revisión.</p>'
                    })
                })
            }
        );
        assert.equal(improveRes.mode, 'improve');
        assert.match(improveRes.bodyHtml, /amable revisión/);

        const sumRes = await runEmailAiAssist(
            { mode: 'summarize', subject: 'Urgente contenedor TK-06', from: 'ops@somoscmi.com', body: 'Favor despachar TK-06 hoy antes de las 4pm.' },
            {
                generateWithGeminiFallback: async () => ({
                    modelUsed: 'gemini-3.5-flash-lite',
                    text: JSON.stringify({
                        summary: 'Se solicita despacho urgente del contenedor TK-06 hoy antes de las 4pm.',
                        keyPoints: ['Contenedor TK-06', 'Límite 4:00 p.m.'],
                        actionItems: ['Coordinar salida en cuarto frío'],
                        urgency: 'alta',
                        detectedData: ['TK-06', '4:00 p.m.']
                    })
                })
            }
        );
        assert.equal(sumRes.urgency, 'alta');
        assert.equal(sumRes.keyPoints.length, 2);
        assert.deepEqual(sumRes.detectedData, ['TK-06', '4:00 p.m.']);

        const repliesRes = await runEmailAiAssist(
            { mode: 'reply_suggestions', subject: 'Consulta stock', body: '¿Tienen disponible producto 33000001?' },
            {
                generateWithGeminiFallback: async () => ({
                    modelUsed: 'gemini-helium',
                    text: JSON.stringify({
                        suggestions: [
                            { label: 'Confirmar disponibilidad', subject: 'Re: Consulta stock', bodyText: 'Confirmamos disponibilidad inmediata.' },
                            { label: 'Pedir cantidades', subject: 'Re: Consulta stock', bodyText: 'Por favor indíquenos las unidades requeridas.' },
                            { label: 'Acuse de recibo', subject: 'Re: Consulta stock', bodyText: 'Recibido, revisamos y confirmamos en breve.' }
                        ]
                    })
                })
            }
        );
        assert.equal(repliesRes.suggestions.length, 3);
        assert.equal(repliesRes.suggestions[0].label, 'Confirmar disponibilidad');

        // Validaciones 400 y 503
        await assert.rejects(() => runEmailAiAssist({ mode: 'invalid_mode' }), (err) => err.statusCode === 400);
        await assert.rejects(() => runEmailAiAssist({ mode: 'draft', prompt: '', subject: '' }), (err) => err.statusCode === 400);
        await assert.rejects(
            () => runEmailAiAssist({ mode: 'summarize', body: 'Texto de prueba' }, { generateWithGeminiFallback: async () => null }),
            (err) => err.statusCode === 503 && err.isClientSafe === true
        );

        // 4. Ruta POST /api/email/ai/assist: rate limiter dedicado + RBAC
        const aiLayer = getRouteLayer('/email/ai/assist', 'post');
        assert.ok(aiLayer.route.stack.length >= 3, 'POST /email/ai/assist debe aplicar rate limiter y middleware RBAC');
        const aiHandler = aiLayer.route.stack.at(-1).handle;

        const res403 = createMockRes();
        await aiHandler(
            { user: { id: 9, role: 'user', permissions: { email: { view: true, create: false } } }, body: { mode: 'draft', prompt: 'Hola' } },
            res403
        );
        assert.equal(res403.state.status, 403);

        const res400 = createMockRes();
        await aiHandler(
            { user: { id: 1, role: 'admin', permissions: {} }, body: { mode: 'unknown' } },
            res400
        );
        assert.equal(res400.state.status, 400);

        // 5. Toggle de pausa/reanudación de notificaciones de escritorio
        const origLS = globalThis.localStorage;
        const origWin = globalThis.window;
        const store = new Map();
        try {
            globalThis.localStorage = {
                getItem: (k) => (store.has(k) ? store.get(k) : null),
                setItem: (k, v) => store.set(k, String(v)),
                removeItem: (k) => store.delete(k)
            };
            globalThis.window = { dispatchEvent: () => true };
            assert.equal(getDesktopNotificationsEnabled(), true);
            assert.equal(setDesktopNotificationsEnabled(false), false);
            assert.equal(getDesktopNotificationsEnabled(), false);
            assert.equal(setDesktopNotificationsEnabled(true), true);
            assert.equal(getDesktopNotificationsEnabled(), true);
        } finally {
            globalThis.localStorage = origLS;
            globalThis.window = origWin;
        }

        // 6. Contratos de integración UI del Copiloto IA y pausa de escritorio
        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const clientSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailClient.jsx'), 'utf8');
        const watcherSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/EmailPushWatcher.jsx'), 'utf8');
        const notifCenterSrc = fs.readFileSync(path.join(rootDir, 'src/components/Security/Notifications/NotificationCenter.jsx'), 'utf8');

        assert.match(composeSrc, /\/api\/email\/ai\/assist/);
        assert.match(composeSrc, /Copiloto IA/);
        assert.match(composeSrc, /replyPrefillText/);
        assert.match(composeSrc, /DOCUMENT_TEMPLATE_DEFS/);
        assert.match(sendDocSrc, /\/api\/email\/ai\/assist/);
        assert.match(sendDocSrc, /Copiloto IA/);
        assert.match(clientSrc, /\/api\/email\/ai\/assist/);
        assert.match(clientSrc, /Resumir IA/);
        assert.match(clientSrc, /Sugerir respuestas/);
        assert.match(clientSrc, /Resumen Ejecutivo IA/);
        assert.match(watcherSrc, /getDesktopNotificationsEnabled/);
        assert.match(notifCenterSrc, /setDesktopNotificationsEnabled/);
    });

    it('Plantillas de correo en ComposeEmailModal resuelven variables reales de cortes, movimientos y resumen sin dejar {{marcadores}}', () => {
        // 1. Utilidades de detección y render seguro (texto + HTML + insensible a mayúsculas)
        assert.equal(hasUnresolvedTemplateVariables('Total: {{total}}'), true);
        assert.equal(hasUnresolvedTemplateVariables('Total: $125.00'), false);
        assert.deepEqual(
            extractUnresolvedTemplateVariables('{{cliente}} del {{fecha_inicio}} al {{fecha_fin}} ({{cliente}})'),
            ['cliente', 'fecha_inicio', 'fecha_fin']
        );
        assert.equal(
            renderEmailTemplate('Cliente: {{CLIENTE}} · Total: {{ total }}', { cliente: 'Avícola', total: '$50.00' }),
            'Cliente: Avícola · Total: $50.00'
        );
        assert.equal(
            renderHtmlEmailTemplate('<p>Cliente: {{cliente}}</p>', { cliente: 'A & B <S.A.>' }),
            '<p>Cliente: A &amp; B &lt;S.A.&gt;</p>'
        );

        const getDef = (key) => DOCUMENT_TEMPLATE_DEFS.find((d) => d.key === key);

        // 2. Corte Diario completo (daily_cut)
        const dailyCutFull = {
            id: 'cut-1',
            title: 'Corte 01/12/2026 al 15/12/2026',
            clientName: 'AVICOLA SALVADOREÑA S.A. DE C.V.',
            startDate: '2026-12-01',
            endDate: '2026-12-15',
            isLocked: true,
            congeladosData: [
                { fecha: '2026-12-01', stockInicial: 10000, entradas: 2000, salidas: 0, stockFinal: 12000, precio: 0.001, totalMonto: 12.00 },
                { fecha: '2026-12-02', stockInicial: 12000, entradas: 0, salidas: 0, stockFinal: 12000, precio: 0.001, totalMonto: 12.00 }
            ],
            preparadosData: [
                { fecha: '2026-12-01', stockInicial: 100, entradas: 0, salidas: 0, stockFinal: 100, precio: 0.038, totalMonto: 3.80 }
            ],
            servicesData: [
                { date: '2026-12-02', description: 'Recepción extraordinaria', quantity: 1, unitPrice: 25, value: 25 }
            ]
        };
        const dailyVars = buildDailyCutTemplateVariables(dailyCutFull);
        assert.equal(dailyVars.cliente, 'AVICOLA SALVADOREÑA S.A. DE C.V.');
        assert.equal(dailyVars.dias, '15');
        assert.equal(dailyVars.almacenaje, '$27.80');
        assert.equal(dailyVars.servicios, '$25.00');
        assert.equal(dailyVars.subtotal, '$52.80');
        assert.equal(dailyVars.iva, '$6.86');
        assert.equal(dailyVars.total, '$59.66');

        const dailyDef = getDef('daily_cut');
        const renderedDailySubj = renderEmailTemplate(dailyDef.defaultSubject, dailyVars);
        const renderedDailyBody = renderEmailTemplate(dailyDef.defaultBody, dailyVars);
        assert.equal(hasUnresolvedTemplateVariables(renderedDailySubj), false);
        assert.equal(hasUnresolvedTemplateVariables(renderedDailyBody), false);
        assert.match(renderedDailyBody, /AVICOLA SALVADOREÑA/);
        assert.match(renderedDailyBody, /Almacenaje: \$27\.80/);
        assert.match(renderedDailyBody, /Total General: \$59\.66/);

        // 2b. Corte Diario en modo resumen (isSummaryOnly con totalsData)
        const dailyCutSummary = {
            id: 'cut-sum',
            title: 'Corte Resumen',
            startDate: '2026-12-16',
            endDate: '2026-12-30',
            isSummaryOnly: true,
            congeladosData: [],
            preparadosData: [],
            servicesData: [],
            totals: {
                totalAlmacenaje: 100,
                serviciosMonto: 20,
                subtotal: 120,
                iva: 15.6,
                totalGeneral: 135.6
            }
        };
        const summaryCutVars = buildDailyCutTemplateVariables(dailyCutSummary);
        assert.equal(summaryCutVars.almacenaje, '$100.00');
        assert.equal(summaryCutVars.servicios, '$20.00');
        assert.equal(summaryCutVars.total, '$135.60');
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(dailyDef.defaultBody, summaryCutVars)), false);

        // 3. Corte de Seguro (insurance_cut)
        const insuranceCut = {
            id: 'ins-1',
            title: 'Corte Seguro Diciembre 2026',
            customerName: 'AVICOLA SALVADOREÑA S.A. DE C.V.',
            warehouseName: 'ALMACENADORA LIL',
            cutoffDate: '2026-12-30',
            premiumRate: 0.10,
            rowsData: [
                { code: 'SKU-1', material: 'Pechuga', units: 10, pounds: 500, baskets: 5, insuredValue: 10000, premium: 10 }
            ]
        };
        const insVars = buildInsuranceCutTemplateVariables(insuranceCut);
        const insDef = getDef('insurance_cut');
        assert.equal(insVars.valor_asegurado, '$10000.00');
        assert.equal(insVars.prima, '$10.00');
        assert.equal(insVars.iva, '$1.30');
        assert.equal(insVars.total, '$11.30');
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(insDef.defaultSubject, insVars)), false);
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(insDef.defaultBody, insVars)), false);

        // 4. Resumen de Actividad (summary)
        const sampleProducts = [
            { id: 'p1', sku: 'P001', description: 'Pollo Entero', category: 'CONGELADOS', stockUnits: 50, stockPounds: 1000, stockBaskets: 20, price: 2 }
        ];
        const sampleMovements = [
            {
                id: 'm1',
                date: '2026-12-10',
                type: 'in',
                refType: 'Envío',
                refNumber: 'ENV-100',
                items: [{ productId: 'p1', qtyUnits: 10, qtyPounds: 250.5, qtyBaskets: 4 }],
                services: [{ description: 'Descarga', quantity: 1, unitPrice: 15, value: 15 }]
            }
        ];
        const summaryBuilt = buildSummaryEmailData({
            products: sampleProducts,
            movements: sampleMovements,
            categoryUnits: { CONGELADOS: 'pounds' },
            startDate: '2026-12-01',
            endDate: '2026-12-30'
        });
        const summaryVars = buildSummaryTemplateVariables({
            products: sampleProducts,
            movements: sampleMovements,
            categoryUnits: { CONGELADOS: 'pounds' },
            startDate: '2026-12-01',
            endDate: '2026-12-30'
        });
        const summaryDef = getDef('summary');
        assert.equal(summaryVars.almacenaje, '$2000.00');
        assert.equal(summaryVars.servicios, '$15.00');
        assert.equal(summaryVars.subtotal, '$2015.00');
        assert.match(summaryBuilt.summaryOnlyHtml, /Resumen de Actividad/);
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(summaryDef.defaultSubject, summaryVars)), false);
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(summaryDef.defaultBody, summaryVars)), false);

        // 5. Nota de Movimiento (movement) y Listado de Movimientos (movements_list)
        const movVars = buildSingleMovementTemplateVariables(sampleMovements[0], { products: sampleProducts });
        const movDef = getDef('movement');
        assert.equal(movVars.referencia, 'Envío #ENV-100');
        assert.equal(movVars.unidades, '10');
        assert.equal(movVars.cestas, '4');
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(movDef.defaultSubject, movVars)), false);
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(movDef.defaultBody, movVars)), false);

        const listVars = buildMovementsListTemplateVariables(sampleMovements, {
            products: sampleProducts,
            startDate: '2026-12-01',
            endDate: '2026-12-30'
        });
        const listDef = getDef('movements_list');
        assert.equal(listVars.cantidad, '1');
        assert.equal(listVars.unidades, '10');
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(listDef.defaultSubject, listVars)), false);
        assert.equal(hasUnresolvedTemplateVariables(renderEmailTemplate(listDef.defaultBody, listVars)), false);

        // 6. Contratos de integración en ComposeEmailModal y SendDocumentEmailModal
        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        assert.match(composeSrc, /renderEmailTemplate/);
        assert.match(composeSrc, /renderHtmlEmailTemplate/);
        assert.match(composeSrc, /buildSummaryEmailData/);
        assert.match(composeSrc, /extractUnresolvedTemplateVariables/);
        assert.match(sendDocSrc, /extractUnresolvedTemplateVariables/);
    });

    it('Redactor de correo en móvil preserva visibilidad del cuerpo (barra de herramientas en 1 fila, adjuntos desplazables y barra inferior compacta)', () => {
        const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        const composeSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(rootDir, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const cssSrc = fs.readFileSync(path.join(rootDir, 'src/index.css'), 'utf8');

        // 1. EmailAttachmentsBox debe vivir dentro de .modal-scroll-body (antes del cierre del scroll y de email-compose-bottom-bar)
        const composeScrollIdx = composeSrc.indexOf('className="modal-scroll-body"');
        const composeAttachIdx = composeSrc.indexOf('<EmailAttachmentsBox');
        const composeBottomIdx = composeSrc.indexOf('className="email-compose-bottom-bar"');
        assert.ok(composeScrollIdx > 0 && composeAttachIdx > composeScrollIdx && composeAttachIdx < composeBottomIdx);

        const composeBetweenAttachAndBottom = composeSrc.slice(composeAttachIdx, composeBottomIdx);
        assert.match(composeBetweenAttachAndBottom, /\/>\s*<\/div>/);

        const sendScrollIdx = sendDocSrc.indexOf('className="modal-scroll-body"');
        const sendAttachIdx = sendDocSrc.indexOf('<EmailAttachmentsBox');
        const sendBottomIdx = sendDocSrc.indexOf('className="email-compose-bottom-bar"');
        assert.ok(sendScrollIdx > 0 && sendAttachIdx > sendScrollIdx && sendAttachIdx < sendBottomIdx);
        const sendBetweenAttachAndBottom = sendDocSrc.slice(sendAttachIdx, sendBottomIdx);
        assert.match(sendBetweenAttachAndBottom, /\/>\s*<\/div>/);

        // 2. En móvil, aplicar plantilla no fuerza la apertura del selector gigante de sistema
        assert.match(composeSrc, /isCompactViewport/);
        assert.match(composeSrc, /email-system-picker-actions/);
        assert.match(composeSrc, /email-show-mobile-only/);

        // 3. Reglas CSS móviles: 100dvh, overscroll-behavior: contain, toolbar horizontal de 1 fila, bottom-bar compacta y sin doble padding <=400px
        assert.match(cssSrc, /\.modal-content\.modal-shell-flex\.email-compose-modal[\s\S]*height:\s*100dvh\s*!important/);
        assert.match(cssSrc, /\.rich-email-editor\.is-minimal\s+\.rich-email-toolbar\s*\{[\s\S]*flex-wrap:\s*nowrap;[\s\S]*overflow-x:\s*auto;/);
        assert.match(cssSrc, /\.rich-email-editor\.is-minimal\s+\.rich-email-hint\s*\{[\s\S]*display:\s*none;/);
        assert.match(cssSrc, /\.email-system-picker-actions\s*\{[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
        assert.match(cssSrc, /\.email-compose-modal\s+\.modal-scroll-body\s*\{[\s\S]*padding-left:\s*0\s*!important;[\s\S]*padding-right:\s*0\s*!important;/);
    });
});
