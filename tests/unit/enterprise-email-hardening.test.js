import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';
import pool from '../../server/db.js';
import app from '../../api/index.js';
import {
    encryptPassword,
    decryptPassword,
    validateMailHost,
    validatePort,
    validateAttachments,
    createImapClient,
    testImapConnection,
    testSmtpConnection,
    sendEmail,
    sanitizeOutgoingEmailHtml,
    syncContactsFromMailbox,
    parseRfc822Message,
    getMessageDetails,
    getMessageAttachment
} from '../../server/services/emailService.js';
import { hasCredentialTargetChanged } from '../../server/routes/email.js';
import {
    parseDocxBytesToHtml,
    parseZipDirectoryPreview
} from '../../src/utils/attachmentPreviewUtils.js';
import {
    BLOCKED_ATTACHMENT_EXTENSIONS,
    validateClientFile,
    sanitizeEmailInlineStyle,
    convertLegacyFontTagsToSpans
} from '../../src/utils/emailHtmlUtils.js';
import {
    buildDailyCutEmailTables,
    buildInsuranceCutEmailTables
} from '../../src/utils/emailSystemDataBuilders.js';
import { parseEmailToMovementDraft } from '../../src/utils/emailToMovementParser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const getRouteLayer = (routePath, method) => {
    const routerStack = app._router.stack
        .find((layer) => layer.route?.path === '/api' || layer.name === 'router')
        ?.handle?.stack || [];
    const layer = routerStack.find((l) => l.route?.path === routePath && l.route?.methods?.[method]);
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${routePath} debe existir`);
    return layer;
};

const createMockRes = () => {
    const state = { status: 200, body: null, headers: {} };
    return {
        state,
        setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
        getHeader(k) { return state.headers[k.toLowerCase()]; },
        status(code) { state.status = code; return this; },
        json(data) { state.body = data; return this; }
    };
};

describe('Endurecimiento Empresarial — Correo, IMAP/SMTP, Adjuntos y Parser', () => {
    const origQuery = pool.query;
    const origNodeEnv = process.env.NODE_ENV;
    const origEncKey = process.env.EMAIL_ENCRYPTION_KEY;
    const origPrevKey = process.env.EMAIL_ENCRYPTION_KEY_PREV;
    const origAllowPorts = process.env.ALLOW_NONSTANDARD_MAIL_PORTS;

    afterEach(() => {
        pool.query = origQuery;
        if (origNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origNodeEnv;
        if (origEncKey === undefined) delete process.env.EMAIL_ENCRYPTION_KEY;
        else process.env.EMAIL_ENCRYPTION_KEY = origEncKey;
        if (origPrevKey === undefined) delete process.env.EMAIL_ENCRYPTION_KEY_PREV;
        else process.env.EMAIL_ENCRYPTION_KEY_PREV = origPrevKey;
        if (origAllowPorts === undefined) delete process.env.ALLOW_NONSTANDARD_MAIL_PORTS;
        else process.env.ALLOW_NONSTANDARD_MAIL_PORTS = origAllowPorts;
    });

    it('1. SMTP SSRF IP-pinning, bloques IPv6/IPv4 reservados, hosts ofuscados y guardia de puertos', async () => {
        // IPv6 reservados adicionales: SIIT, Teredo, Discard, Benchmarking, Orchid, Site-local
        const blockedV6 = [
            '::ffff:0:127.0.0.1',
            '0:0:0:0:ffff:0:c000:0201',
            '2001:0000:4136:e378::1',
            '0100::1',
            '2001:2::1',
            '2001:10::1',
            'fec0::1'
        ];
        for (const addr of blockedV6) {
            assert.equal(validateMailHost(addr).valid, false, `Debió bloquear IPv6 reservado: ${addr}`);
        }

        // IPv4 reservados adicionales: IETF/TEST-NET/Benchmarking
        const blockedV4 = [
            '192.0.0.1',
            '192.0.2.55',
            '198.18.0.1',
            '198.19.255.254',
            '198.51.100.10',
            '203.0.113.7'
        ];
        for (const addr of blockedV4) {
            assert.equal(validateMailHost(addr).valid, false, `Debió bloquear IPv4 reservado: ${addr}`);
        }

        // Hosts de etiqueta única y direcciones IPv4 ofuscadas (decimal/octal/hex/corto)
        const blockedObfuscated = ['redis', 'metadata', '2130706433', '0177.0.0.1', '127.1', '0x7f.0.0.1', '0x7f000001'];
        for (const host of blockedObfuscated) {
            assert.equal(validateMailHost(host).valid, false, `Debió bloquear host ofuscado/simple: ${host}`);
        }

        // Guardia de puertos estándar IMAP/SMTP
        assert.equal(validatePort(993, 993, 'imap'), 993);
        assert.equal(validatePort(143, 993, 'imap'), 143);
        assert.equal(validatePort(465, 465, 'smtp'), 465);
        assert.equal(validatePort(587, 465, 'smtp'), 587);
        assert.equal(validatePort(25, 465, 'smtp'), 25);
        assert.equal(validatePort(2525, 465, 'smtp'), 2525);
        assert.throws(() => validatePort(6379, 993, 'imap'), (err) => err.statusCode === 400);
        assert.throws(() => validatePort(3306, 465, 'smtp'), (err) => err.statusCode === 400);
        assert.throws(() => validatePort(22, 465, 'smtp'), (err) => err.statusCode === 400);
        process.env.ALLOW_NONSTANDARD_MAIL_PORTS = 'true';
        assert.equal(validatePort(2587, 465, 'smtp'), 2587);
        delete process.env.ALLOW_NONSTANDARD_MAIL_PORTS;

        // SMTP IP-pinning en testSmtpConnection y sendEmail (sin dnsLookup) + from estructurado
        let capturedVerifyOpts = null;
        const verifyRes = await testSmtpConnection(
            {
                email: 'ops@empresa.com',
                plainPassword: 'secret',
                smtp_host: 'smtp.empresa.com',
                smtp_port: 465,
                smtp_secure: true
            },
            {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                createTransport: (opts) => {
                    capturedVerifyOpts = opts;
                    return { async verify() { return true; }, close() {} };
                }
            }
        );
        assert.equal(verifyRes.ok, true);
        assert.equal(capturedVerifyOpts.host, '93.184.216.34');
        assert.equal(capturedVerifyOpts.servername, 'smtp.empresa.com');
        assert.equal(capturedVerifyOpts.tls?.servername, 'smtp.empresa.com');
        assert.equal('dnsLookup' in capturedVerifyOpts, false);

        let capturedSendTransportOpts = null;
        let capturedMailOpts = null;
        const sendRes = await sendEmail(
            {
                email: 'ops@empresa.com',
                display_name: 'Cuarto Frio \\',
                plainPassword: 'secret',
                smtp_host: 'smtp.empresa.com',
                smtp_port: 587,
                smtp_secure: false
            },
            {
                to: 'cliente@empresa.com',
                subject: 'Prueba Pinning',
                text: 'Hola'
            },
            {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                createTransport: (opts) => {
                    capturedSendTransportOpts = opts;
                    return {
                        async sendMail(mailOpts) {
                            capturedMailOpts = mailOpts;
                            return { messageId: '<pin-1@empresa.com>', accepted: ['cliente@empresa.com'], rejected: [] };
                        },
                        close() {}
                    };
                },
                skipSentAppend: true
            }
        );
        assert.equal(sendRes.success, true);
        assert.equal(capturedSendTransportOpts.host, '93.184.216.34');
        assert.equal(capturedSendTransportOpts.servername, 'smtp.empresa.com');
        assert.equal(capturedSendTransportOpts.tls?.servername, 'smtp.empresa.com');
        assert.deepEqual(capturedMailOpts.from, { name: 'Cuarto Frio \\', address: 'ops@empresa.com' });
    });

    it('2. Sanitizador HTML saliente basado en parser bloquea atributos sin espacio, URI peligrosos, CSS phishing y adjuntos huérfanos', async () => {
        const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const hostileHtml = [
            '<img src="https://ok.example/a.png"onerror="alert(1)">',
            '<a title="x"href="javascript:alert(2)">Mal</a>',
            '<table background="javascript:alert(3)" border="1"><tr><td style="position:fixed;z-index:9999;inset:0;color:#0f172a;background-image:url(https://evil.test/x);font-size:14px;\\65xpression(1)">Seguro</td></tr></table>',
            '<details open ontoggle="alert(4)">Detalle</details>',
            '<video poster="javascript:alert(5)"><source src="https://evil.test/v.mp4"></video>',
            '<template><script>alert(6)</script></template>',
            '<svg><animate onbegin="alert(7)"/><img src="data:image/png;base64,' + tinyPngB64 + '"></svg>'
        ].join('');

        const clean = sanitizeOutgoingEmailHtml(hostileHtml);
        assert.doesNotMatch(clean, /onerror/i);
        assert.doesNotMatch(clean, /javascript:/i);
        assert.doesNotMatch(clean, /background=/i);
        assert.doesNotMatch(clean, /position\s*:/i);
        assert.doesNotMatch(clean, /z-index\s*:/i);
        assert.doesNotMatch(clean, /inset\s*:/i);
        assert.doesNotMatch(clean, /background-image/i);
        assert.doesNotMatch(clean, /url\s*\(/i);
        assert.doesNotMatch(clean, /<details|<video|<source|<template|<svg|<animate|<script/i);
        assert.match(clean, /color:\s*#0f172a/i);
        assert.match(clean, /font-size:\s*14px/i);
        assert.match(clean, /<img src="https:\/\/ok\.example\/a\.png">/i);

        // sanitizeOutgoingEmailHtml corre ANTES de extractInlineDataImages: <svg> descartado no deja adjunto CID huérfano
        let capturedAttachments = null;
        await sendEmail(
            {
                email: 'ops@empresa.com',
                plainPassword: 'secret',
                smtp_host: 'smtp.empresa.com',
                smtp_port: 465,
                smtp_secure: true
            },
            {
                to: 'cliente@empresa.com',
                subject: 'Sin huérfanos',
                html: `<p>Hola</p><svg><img src="data:image/png;base64,${tinyPngB64}"></svg>`
            },
            {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                createTransport: () => ({
                    async sendMail(opts) {
                        capturedAttachments = opts.attachments;
                        return { messageId: '<no-orphan@empresa.com>', accepted: ['cliente@empresa.com'], rejected: [] };
                    },
                    close() {}
                }),
                skipSentAppend: true
            }
        );
        assert.equal(capturedAttachments.length, 0, 'Etiquetas eliminadas no deben generar adjuntos inline CID huérfanos');

        // Extensiones bloqueadas ampliadas en servidor y cliente + validación MIME
        const newlyBlocked = ['.html', '.htm', '.svg', '.xhtml', '.lnk', '.iso', '.chm', '.dll', '.docm', '.xlsm', '.pptm', '.reg', '.wsf', '.wsh'];
        for (const ext of newlyBlocked) {
            assert.equal(BLOCKED_ATTACHMENT_EXTENSIONS.has(ext), true, `Cliente debe bloquear ${ext}`);
            assert.equal(validateClientFile({ name: `doc${ext}`, size: 128 }, []).valid, false);
            const srvRes = validateAttachments([{
                filename: `doc${ext}`,
                contentType: 'application/octet-stream',
                contentBase64: Buffer.from('abc').toString('base64')
            }]);
            assert.equal(srvRes.valid, false, `Servidor debe bloquear ${ext}`);
        }

        // Validación estricta de contentType
        assert.equal(validateAttachments([{
            filename: 'datos.csv',
            contentType: 'text/csv;charset=utf-8',
            contentBase64: Buffer.from('a,b').toString('base64')
        }]).valid, true);
        assert.equal(validateAttachments([{
            filename: 'datos.txt',
            contentType: 'text/plain; name="evil.exe"',
            contentBase64: Buffer.from('hola').toString('base64')
        }]).valid, false);
        assert.equal(validateAttachments([{
            filename: 'datos.txt',
            contentType: 'invalid mime',
            contentBase64: Buffer.from('hola').toString('base64')
        }]).valid, false);
    });

    it('3. ImapFlow listener anti-crash, deadline en syncContactsFromMailbox, presupuesto 1.5 MB inline, rotación de clave y errores sanitizados', async () => {
        // Listener de error inmediato en createImapClient (no debe lanzar ERR_UNHANDLED_ERROR)
        class EmitterImap extends EventEmitter {
            constructor(opts) {
                super();
                this.opts = opts;
            }
        }
        const client = createImapClient(
            { email: 'ops@empresa.com', plainPassword: 'pw', imap_host: 'imap.empresa.com', imap_port: 993 },
            { ImapFlow: EmitterImap }
        );
        assert.ok(client.listenerCount('error') >= 1, 'createImapClient debe adjuntar listener error inmediatamente');
        assert.doesNotThrow(() => client.emit('error', new Error('ECONNRESET socket')));

        // syncContactsFromMailbox cierra cliente si connect() falla
        let closedOnConnectFail = false;
        class ConnectFailImap {
            async connect() { throw new Error('connect boom'); }
            close() { closedOnConnectFail = true; }
        }
        await assert.rejects(
            () => syncContactsFromMailbox(
                { email: 'ops@empresa.com', plainPassword: 'pw', imap_host: 'imap.empresa.com', imap_port: 993 },
                {},
                { ImapFlow: ConnectFailImap, lookup: async () => [{ address: '93.184.216.34', family: 4 }] }
            ),
            /connect boom/
        );
        assert.equal(closedOnConnectFail, true);

        // parseRfc822Message aplica presupuesto acumulativo de 1.5 MB priorizando imágenes inline CID
        const bigPartA = Buffer.alloc(1024 * 1024, 0x41).toString('base64'); // 1 MB regular
        const bigPartB = Buffer.alloc(1024 * 1024, 0x42).toString('base64'); // 1 MB regular (excede 1.5 MB acumulado)
        const tinyInlineImg = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64').toString('base64');
        const boundary = '----budget-boundary';
        const rawMime = [
            'From: a@empresa.com',
            'To: b@empresa.com',
            'Subject: Presupuesto Inline',
            'MIME-Version: 1.0',
            `Content-Type: multipart/mixed; boundary="${boundary}"`,
            '',
            `--${boundary}`,
            'Content-Type: application/pdf; name="uno.pdf"',
            'Content-Disposition: attachment; filename="uno.pdf"',
            'Content-Transfer-Encoding: base64',
            '',
            bigPartA,
            `--${boundary}`,
            'Content-Type: application/pdf; name="dos.pdf"',
            'Content-Disposition: attachment; filename="dos.pdf"',
            'Content-Transfer-Encoding: base64',
            '',
            bigPartB,
            `--${boundary}`,
            'Content-Type: image/png; name="logo.png"',
            'Content-ID: <logo@empresa.com>',
            'Content-Disposition: inline; filename="logo.png"',
            'Content-Transfer-Encoding: base64',
            '',
            tinyInlineImg,
            `--${boundary}--`
        ].join('\r\n');
        const parsedBudget = await parseRfc822Message(Buffer.from(rawMime, 'utf8'));
        assert.equal(parsedBudget.attachments.length, 3);
        // Logo inline CID (índice 2) tiene prioridad y cabe; uno.pdf (1 MB) cabe; dos.pdf (+1 MB > 1.5 MB) se omite de inline
        assert.equal(parsedBudget.attachments[2].hasInlineContent, true);
        assert.equal(parsedBudget.attachments[0].hasInlineContent, true);
        assert.equal(parsedBudget.attachments[1].hasInlineContent, false);
        assert.equal(parsedBudget.attachments[1].contentBase64, null);

        // getMessageDetails respeta markSeen: false y destruye stream al superar 50 MB
        let markSeenCalls = 0;
        let streamDestroyed = false;
        let clientClosed = false;
        class FakeDetailsImap {
            async connect() {}
            async getMailboxLock() { return { release() {} }; }
            async messageFlagsAdd() { markSeenCalls += 1; }
            async download(uid) {
                if (uid === '999') {
                    const bigChunk = Buffer.alloc(26 * 1024 * 1024, 0x41);
                    return {
                        content: {
                            destroy() { streamDestroyed = true; },
                            async *[Symbol.asyncIterator]() {
                                yield bigChunk;
                                yield bigChunk;
                            }
                        }
                    };
                }
                return {
                    content: (async function* () {
                        yield Buffer.from('From: a@b.com\r\nSubject: Hi\r\n\r\nBody', 'utf8');
                    })()
                };
            }
            async logout() {}
            close() { clientClosed = true; }
        }
        const readOnlyDetail = await getMessageDetails(
            { email: 'a@empresa.com', plainPassword: 'pw', imap_host: 'imap.empresa.com' },
            'INBOX',
            5,
            { ImapFlow: FakeDetailsImap, lookup: async () => [{ address: '93.184.216.34', family: 4 }], markSeen: false }
        );
        assert.equal(readOnlyDetail.subject, 'Hi');
        assert.equal(markSeenCalls, 0);

        await assert.rejects(
            () => getMessageAttachment(
                { email: 'a@empresa.com', plainPassword: 'pw', imap_host: 'imap.empresa.com' },
                'INBOX',
                999,
                0,
                { ImapFlow: FakeDetailsImap, lookup: async () => [{ address: '93.184.216.34', family: 4 }] }
            ),
            (err) => err.statusCode === 413
        );
        assert.equal(streamDestroyed, true);
        assert.equal(clientClosed, true);

        // Rotación de clave EMAIL_ENCRYPTION_KEY_PREV y error 400 amigable en fallo GCM
        process.env.EMAIL_ENCRYPTION_KEY = 'old-key-v1';
        const encryptedWithOld = encryptPassword('ClaveRotada!2026');
        process.env.EMAIL_ENCRYPTION_KEY = 'new-key-v2';
        process.env.EMAIL_ENCRYPTION_KEY_PREV = 'old-key-v1';
        assert.equal(decryptPassword(encryptedWithOld), 'ClaveRotada!2026');

        delete process.env.EMAIL_ENCRYPTION_KEY_PREV;
        assert.throws(
            () => decryptPassword(encryptedWithOld),
            (err) => err.statusCode === 400 && /No se pudo descifrar la contraseña guardada/i.test(err.message)
        );

        // Sanitización de errores internos en producción
        process.env.NODE_ENV = 'production';
        const prodSmtpErr = await testSmtpConnection(
            { email: 'ops@empresa.com', plainPassword: 'pw', smtp_host: 'smtp.empresa.com', smtp_port: 465 },
            {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                createTransport: () => ({
                    async verify() {
                        const e = new Error('getaddrinfo ENOTFOUND internal.cluster.local 10.2.3.4 OpenSSL:0A000086');
                        e.code = 'ENOTFOUND';
                        throw e;
                    },
                    close() {}
                })
            }
        );
        assert.equal(prodSmtpErr.ok, false);
        assert.doesNotMatch(prodSmtpErr.error, /OpenSSL|internal\.cluster|10\.2\.3\.4/i);

        const prodImapErr = await testImapConnection(
            { email: 'ops@empresa.com', plainPassword: 'pw', imap_host: 'imap.empresa.com', imap_port: 993 },
            {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                ImapFlow: class {
                    async connect() {
                        const e = new Error('SSL routines:tls_process_server_certificate:self signed');
                        throw e;
                    }
                    close() {}
                }
            }
        );
        assert.equal(prodImapErr.ok, false);
        assert.doesNotMatch(prodImapErr.error, /SSL routines|tls_process/i);
    });

    it('4. Rutas /email/* detectan downgrade TLS, colisión username/email, firma >100 KB y reloj MySQL UTC_TIMESTAMP(3)', async () => {
        const existingAccount = {
            email: 'ops@empresa.com',
            auth_username: 'ops@empresa.com',
            imap_host: 'imap.empresa.com',
            imap_port: 993,
            imap_secure: 1,
            imap_tls_reject_unauthorized: 1,
            smtp_host: 'smtp.empresa.com',
            smtp_port: 465,
            smtp_secure: 1,
            smtp_tls_reject_unauthorized: 1
        };

        assert.equal(hasCredentialTargetChanged(existingAccount, {
            email: 'ops@empresa.com',
            imapHost: 'imap.empresa.com',
            smtpHost: 'smtp.empresa.com',
            imapPort: 993,
            smtpPort: 465,
            imapSecure: 1,
            smtpSecure: 1,
            imapTlsReject: 1,
            smtpTlsReject: 1
        }), false);

        // Downgrade TLS / cambio de puerto / desactivar verificación de certificado
        assert.equal(hasCredentialTargetChanged(existingAccount, { smtpTlsReject: 0 }), true);
        assert.equal(hasCredentialTargetChanged(existingAccount, { imapTlsReject: false }), true);
        assert.equal(hasCredentialTargetChanged(existingAccount, { smtpSecure: false }), true);
        assert.equal(hasCredentialTargetChanged(existingAccount, { imapPort: 143 }), true);
        assert.equal(hasCredentialTargetChanged(existingAccount, { smtpPort: 25 }), true);

        // POST /email/config rechaza colisión con users.username (409) y firma > 100 KB (400)
        const postCfgHandler = getRouteLayer('/email/config', 'post').route.stack.at(-1).handle;
        pool.query = async (sql) => {
            if (sql.includes('SELECT email FROM users WHERE id = ?')) return [[]];
            if (sql.includes('WHERE LOWER(username) = LOWER(?)')) {
                return [[{ id: 99, username: 'spoof@empresa.com' }]];
            }
            return [[]];
        };
        const resUsernameSpoof = createMockRes();
        await postCfgHandler(
            {
                user: { id: 7, username: 'op7', role: 'admin' },
                body: {
                    email: 'spoof@empresa.com',
                    password: 'SecretPassword!26',
                    imap_host: 'imap.empresa.com',
                    smtp_host: 'smtp.empresa.com'
                }
            },
            resUsernameSpoof
        );
        assert.equal(resUsernameSpoof.state.status, 409);

        pool.query = async () => [[]];
        const resHugeSig = createMockRes();
        await postCfgHandler(
            {
                user: { id: 7, username: 'op7', role: 'admin' },
                body: {
                    email: 'ok@empresa.com',
                    password: 'SecretPassword!26',
                    imap_host: 'imap.empresa.com',
                    smtp_host: 'smtp.empresa.com',
                    signature_html: `<p>${'A'.repeat(105 * 1024)}</p>`
                }
            },
            resHugeSig
        );
        assert.equal(resHugeSig.state.status, 400);
        assert.match(resHugeSig.state.body.error, /100 KB/i);

        // GET /email/notifications/check usa UTC_TIMESTAMP(3) con ventana de traslape de 5s
        const checkHandler = getRouteLayer('/email/notifications/check', 'get').route.stack.at(-1).handle;
        let capturedSinceEpochParam = null;
        pool.query = async (sql, params) => {
            if (sql.includes('FROM user_email_accounts')) {
                return [[{
                    id: 'acc-1',
                    userId: 7,
                    email: 'ops@empresa.com',
                    password: encryptPassword('secret'),
                    imap_host: 'imap.empresa.com',
                    smtp_host: 'smtp.empresa.com',
                    preferences_json: JSON.stringify({ pushNotifyIncoming: false, pushNotifyFailed: true })
                }]];
            }
            if (sql.includes('UTC_TIMESTAMP(3)')) {
                return [[{ dbUtcNow: '2026-12-29 19:00:00.500', dbEpochSec: 1798570800 }]];
            }
            if (sql.includes('FROM email_send_history')) {
                capturedSinceEpochParam = params[1];
                return [[]];
            }
            return [[]];
        };
        const resCheck = createMockRes();
        await checkHandler(
            {
                user: { id: 7, role: 'admin' },
                query: { sinceFailedAt: '2026-12-29T19:00:00.000Z' }
            },
            resCheck
        );
        assert.equal(resCheck.state.status, 200);
        assert.equal(resCheck.state.body.serverTime, '2026-12-29T19:00:00.500Z');
        assert.equal(capturedSinceEpochParam, Math.floor(Date.parse('2026-12-29T19:00:00.000Z') / 1000) - 5);
    });

    it('5. Guardias anti-bomba ZIP/DOCX, exclusión de SVG en DOCX y entidades XML seguras', () => {
        // ZIP con > 200 entradas debe rechazarse antes de descomprimir
        const manyEntries = {};
        for (let i = 0; i < 205; i += 1) {
            manyEntries[`file-${i}.txt`] = strToU8('x');
        }
        const bombCountZip = zipSync(manyEntries, { level: 0 });
        assert.throws(
            () => parseZipDirectoryPreview(bombCountZip),
            /límite de seguridad de 200/i
        );

        // ZIP con archivo descomprimido > 15 MB debe rechazarse
        const hugeSingleZip = zipSync({ 'bomb.txt': new Uint8Array(16 * 1024 * 1024) }, { level: 6 });
        assert.throws(
            () => parseZipDirectoryPreview(hugeSingleZip),
            /15 MB/i
        );

        // DOCX excluye word/media/*.svg y protege decodeXmlEntities ante codepoints fuera de rango
        const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
        const docxWithSvgAndBadEntity = zipSync({
            'word/_rels/document.xml.rels': strToU8(
                '<?xml version="1.0" encoding="UTF-8"?>' +
                '<Relationships>' +
                '<Relationship Id="rId1" Target="media/evil.svg" />' +
                '<Relationship Id="rId2" Target="media/ok.png" />' +
                '</Relationships>'
            ),
            'word/media/evil.svg': strToU8('<svg onload="alert(1)"></svg>'),
            'word/media/ok.png': new Uint8Array(tinyPng),
            'word/document.xml': strToU8(
                '<?xml version="1.0" encoding="UTF-8"?>' +
                '<w:document><w:body>' +
                '<w:p><w:r><w:t>Texto &#99999999; &#x110000; &#0; seguro</w:t></w:r></w:p>' +
                '<w:p><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p>' +
                '<w:p><w:r><w:drawing><a:blip r:embed="rId2"/></w:drawing></w:r></w:p>' +
                '</w:body></w:document>'
            )
        });
        const rendered = parseDocxBytesToHtml(docxWithSvgAndBadEntity, { useBlobUrls: false });
        assert.match(rendered.html, /Texto\s+seguro/);
        assert.doesNotMatch(rendered.html, /image\/svg/i);
        assert.match(rendered.html, /data:image\/png;base64,/);

        // sanitizeEmailInlineStyle y convertLegacyFontTagsToSpans
        const cleanCss = sanitizeEmailInlineStyle('position: absolute; z-index: 9999; top: 0; inset: 0; background-image: url(https://evil); expression(1); behavior: url(x); color: #1e293b; font-size: 14px');
        assert.equal(cleanCss, 'color: #1e293b; font-size: 14px');

        const safeFont = convertLegacyFontTagsToSpans('<font face="Arial;position:fixed" color="#111\'><script>">Hola</font>');
        assert.doesNotMatch(safeFont, /position:fixed|<script>/i);
        assert.match(safeFont, /font-family:\s*Arialposition:fixed|font-family:\s*Arial/i);
    });

    it('6. emailToMovementParser valida fechas calendario, preserva celdas vacías, comas decimales, SKU seguro y temps positivas', () => {
        const catalog = [
            { id: 'p-1', sku: '303000410', description: 'MEDALLON F 2200 G' },
            { id: 'p-2', sku: '303000999', description: 'PECHUGA REFRIGERADA' }
        ];

        // 1. Fecha inválida 2026-02-31 debe rechazarse y usar fecha de respaldo del correo
        const badDateDraft = parseEmailToMovementDraft({
            subject: 'Ingreso Contenedor 8810',
            text: 'Fecha: 2026-02-31 · Documento 300041',
            date: '2026-12-20T14:00:00.000Z'
        }, catalog, ['Factura']);
        assert.equal(badDateDraft.draft.date, '2026-12-20');
        // Documento 300041 (subcadena de 303000410) NO debe hacer falso match de SKU
        assert.equal(badDateDraft.stats.matchedItemsCount, 0);

        // 2. Tabla con encabezados, celda vacía, coma decimal (12,50 -> 12.5 sin inflar 100x) y temperatura positiva (+4,5 y 0)
        const tableHtml = `
          <table>
            <tr>
              <th>SKU</th><th>Descripción</th><th>Observación</th><th>Temp</th><th>Unidades</th><th>Libras</th><th>Cestas</th>
            </tr>
            <tr>
              <td>303000410</td><td>MEDALLON F 2200 G</td><td></td><td>-14,5</td><td>100</td><td>12,50</td><td>4</td>
            </tr>
            <tr>
              <td>303000999</td><td>PECHUGA REFRIGERADA</td><td></td><td>4.5</td><td>50</td><td>250,75</td><td></td>
            </tr>
          </table>
        `;
        const parsed = parseEmailToMovementDraft({
            subject: 'Ingreso Contenedor 9100',
            html: tableHtml,
            date: '2026-12-28T15:00:00.000Z'
        }, catalog, ['Factura']);

        assert.equal(parsed.stats.matchedItemsCount, 2);
        assert.equal(parsed.draft.items[0].productId, 'p-1');
        assert.equal(parsed.draft.items[0].temperature, -14.5);
        assert.equal(parsed.draft.items[0].qtyUnits, 100);
        assert.equal(parsed.draft.items[0].qtyPounds, 12.5);
        assert.equal(parsed.draft.items[0].qtyBaskets, 4);

        assert.equal(parsed.draft.items[1].productId, 'p-2');
        assert.equal(parsed.draft.items[1].temperature, 4.5);
        assert.equal(parsed.draft.items[1].qtyUnits, 50);
        assert.equal(parsed.draft.items[1].qtyPounds, 250.75);
        assert.equal(parsed.draft.items[1].qtyBaskets, '');
    });

    it('7. emailSystemDataBuilders muestra precios unitarios de 3 decimales ($0.003), no muta cortes bloqueados y suma primas de fila', () => {
        const lockedCut = {
            id: 'cut-locked-1',
            isLocked: true,
            startDate: '2026-12-01',
            endDate: '2026-12-02',
            congeladosData: [
                { fecha: '2026-12-01', descripcion: 'Congelado', stockInicial: 1000, entradas: 0, salidas: 0, stockFinal: 1000, precio: 0.001, totalMonto: 1.00 },
                // En un corte bloqueado con ajuste histórico congelado, stockInicial (950) NO debe reescribirse por cascada
                { fecha: '2026-12-02', descripcion: 'Congelado', stockInicial: 950, entradas: 0, salidas: 0, stockFinal: 950, precio: 0.001, totalMonto: 0.95 }
            ],
            preparadosData: [],
            servicesData: [
                { date: '2026-12-01', description: 'Temperatura Promedio -13.0°C (1000 lbs)', quantity: 1000, unitPrice: 0.003, value: 3.00 }
            ]
        };

        const builtCut = buildDailyCutEmailTables(lockedCut, { includeDetail: true });
        assert.match(builtCut.html, /\$0\.003/, 'Precio unitario de 3 decimales ($0.003) no debe truncarse a $0.00');
        assert.equal(builtCut.summaryParams.congeladosRows[1].stockInicial, 950, 'Corte bloqueado no debe mutarse vía ensureCascadingIntegrity');
        assert.equal(builtCut.summaryParams.congeladosRows[1].stockFinal, 950);

        // Corte de seguro sin savedTotals.totalPremium suma row.premium en lugar de recalcular con deriva
        const insCut = buildInsuranceCutEmailTables({
            id: 'ins-1',
            cutoffDate: '2026-12-31',
            premiumRate: 0.10,
            rowsData: [
                { code: 'A', material: 'Prod A', units: 10, pounds: 100, baskets: 0, insuredValue: 1000, premium: 1.05 },
                { code: 'B', material: 'Prod B', units: 10, pounds: 100, baskets: 0, insuredValue: 1000, premium: 1.05 }
            ]
        }, { includeDetail: false });
        assert.equal(insCut.excelParams.totals.totalPremium, 2.10);
        assert.equal(insCut.excelParams.totals.totalIva, 0.27);
        assert.equal(insCut.excelParams.totals.totalWithIva, 2.37);
    });

    it('8. Guardias estructurales en componentes Frontend (sandbox preview, RBAC, offline, AbortController y MovementForm/List)', () => {
        const previewSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/EmailAttachmentPreviewModal.jsx'), 'utf8');
        const clientSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/EmailClient.jsx'), 'utf8');
        const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/EmailSettingsPanel.jsx'), 'utf8');
        const composeSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/ComposeEmailModal.jsx'), 'utf8');
        const sendDocSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/SendDocumentEmailModal.jsx'), 'utf8');
        const watcherSrc = fs.readFileSync(path.join(ROOT, 'src/components/Email/EmailPushWatcher.jsx'), 'utf8');
        const movFormSrc = fs.readFileSync(path.join(ROOT, 'src/components/Movements/MovementForm.jsx'), 'utf8');
        const movListSrc = fs.readFileSync(path.join(ROOT, 'src/components/Movements/MovementList.jsx'), 'utf8');
        const movDetailSrc = fs.readFileSync(path.join(ROOT, 'src/components/Movements/MovementDetailModal.jsx'), 'utf8');

        // Visor de adjuntos: sin dangerouslySetInnerHTML en host DOM, usa sandboxed iframe + CSP
        assert.doesNotMatch(previewSrc, /dangerouslySetInnerHTML/);
        assert.match(previewSrc, /buildSandboxedDocPreviewSrcDoc/);

        // EmailClient: 'style' en FORBID_TAGS, bulk sync con data.uids, gating de configuración
        assert.match(clientSrc, /FORBID_TAGS:\s*\[[^\]]*'style'/);
        assert.match(clientSrc, /Array\.isArray\(data\.uids\)/);
        assert.match(clientSrc, /allowManageConfig/);

        // EmailSettingsPanel: notifyEmailConfigUpdated en disconnect y { contacts } en sync
        assert.match(settingsSrc, /onSaved\?\.\(\{\s*contacts:/);

        // ComposeEmailModal: sin bypass RBAC || *.length > 0 y con ensureOnlineForSensitiveAction
        assert.doesNotMatch(composeSrc, /\|\|\s*movements\.length\s*>\s*0/);
        assert.doesNotMatch(composeSrc, /\|\|\s*dailyCuts\.length\s*>\s*0/);
        assert.doesNotMatch(composeSrc, /\|\|\s*insuranceCuts\.length\s*>\s*0/);
        assert.match(composeSrc, /ensureOnlineForSensitiveAction/);
        assert.match(composeSrc, /isPageAccessible/);

        // SendDocumentEmailModal: gate RBAC de configuración, exigencia de adjunto y guardia offline
        assert.match(sendDocSrc, /allowManageEmailConfig/);
        assert.match(sendDocSrc, /hasDirectEmailAccess/);
        assert.match(sendDocSrc, /ensureOnlineForSensitiveAction/);

        // EmailPushWatcher: AbortController por efecto e inFlight local
        assert.match(watcherSrc, /new AbortController\(\)/);
        assert.doesNotMatch(watcherSrc, /inFlightRef/);

        // MovementForm / MovementList / MovementDetailModal
        assert.match(movFormSrc, /initialData\.auditUser \|\| currentUser\?\.username/);
        assert.match(movFormSrc, /temperaturePenaltyWarning/);
        assert.match(movFormSrc, /ArrowDown/);
        assert.match(movListSrc, /allowSendEmail/);
        assert.match(movDetailSrc, /allowSendEmail/);
    });
});
