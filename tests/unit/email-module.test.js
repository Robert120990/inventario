import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pool from '../../server/db.js';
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
    sendEmail,
    extractInlineDataImages,
    sanitizeOutgoingEmailHtml,
    normalizeEmailGlobalSettings,
    MAX_ATTACHMENTS_COUNT,
    MAX_TOTAL_ATTACHMENTS_BYTES
} from '../../server/services/emailService.js';
import {
    renderEmailTemplate,
    resolveDocumentEmailDefaults,
    mergeRecipientEmail
} from '../../src/utils/emailSettingsUtils.js';
import {
    plainTextToHtml,
    htmlToPlainText,
    tsvTextToHtmlTable,
    buildEditableTableHtml,
    normalizeEmailTableHtml,
    buildSummaryTableHtml,
    validateClientFile,
    estimateInlineDataImagesBytes,
    MAX_EMAIL_ATTACHMENTS,
    MAX_EMAIL_TOTAL_BYTES
} from '../../src/utils/emailHtmlUtils.js';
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
});
