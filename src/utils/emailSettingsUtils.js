export const MAIL_PRESETS = [
  {
    id: 'cpanel',
    label: 'cPanel / Bluehost',
    imap_host: 'box5644.bluehost.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'box5644.bluehost.com',
    smtp_port: 465,
    smtp_secure: true
  },
  {
    id: 'gmail',
    label: 'Gmail',
    imap_host: 'imap.gmail.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.gmail.com',
    smtp_port: 465,
    smtp_secure: true
  },
  {
    id: 'outlook',
    label: 'Outlook / 365',
    imap_host: 'outlook.office365.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.office365.com',
    smtp_port: 587,
    smtp_secure: false
  },
  {
    id: 'zoho',
    label: 'Zoho Mail',
    imap_host: 'imap.zoho.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.zoho.com',
    smtp_port: 465,
    smtp_secure: true
  },
  {
    id: 'yahoo',
    label: 'Yahoo Mail',
    imap_host: 'imap.mail.yahoo.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.mail.yahoo.com',
    smtp_port: 465,
    smtp_secure: true
  },
  {
    id: 'custom',
    label: 'Personalizado'
  }
];

export const detectMailPreset = (imapHost, smtpHost) => {
  const found = MAIL_PRESETS.find(
    (p) => p.imap_host &&
      p.imap_host.toLowerCase() === String(imapHost || '').toLowerCase() &&
      p.smtp_host.toLowerCase() === String(smtpHost || '').toLowerCase()
  );
  return found ? found.id : 'custom';
};

export const CONTACT_CATEGORIES = ['CMI', 'SIPE', 'Cliente', 'Facturación', 'Seguros', 'Logística', 'Interno', 'Proveedor'];

export const PRIORITY_CONTACT_DOMAINS = ['somoscmi.com', 'sipesv.com'];

export const isPriorityContactEmail = (email) => {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  if (at <= 0) return false;
  const domain = clean.slice(at + 1);
  return PRIORITY_CONTACT_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
};

export const sortContactsByPriority = (contacts = []) => {
  if (!Array.isArray(contacts)) return [];
  return [...contacts].sort((a, b) => {
    const aPri = isPriorityContactEmail(a?.email) ? 1 : 0;
    const bPri = isPriorityContactEmail(b?.email) ? 1 : 0;
    if (bPri !== aPri) return bPri - aPri;
    return 0;
  });
};

export const DOCUMENT_TEMPLATE_DEFS = [
  {
    key: 'daily_cut',
    label: 'Corte Diario (Cuarto Frío)',
    formats: [
      { id: 'pdf', label: 'PDF (.pdf)' },
      { id: 'xlsx', label: 'Excel (.xlsx)' },
      { id: 'word', label: 'Word (.doc)' },
      { id: 'csv', label: 'CSV (.csv)' }
    ],
    defaultFormats: ['pdf', 'xlsx'],
    variables: ['{{cliente}}', '{{titulo}}', '{{fecha_inicio}}', '{{fecha_fin}}', '{{dias}}', '{{almacenaje}}', '{{servicios}}', '{{subtotal}}', '{{iva}}', '{{total}}'],
    defaultSubject: 'Corte del día {{fecha_inicio}} al día {{fecha_fin}}',
    defaultBody: 'Estimados,\n\nSe adjunta el reporte de Cuadro Cliente Cuarto Frío ({{cliente}}) correspondiente al período del {{fecha_inicio}} al {{fecha_fin}} ({{dias}} días).\n\nResumen financiero:\n- Almacenaje: {{almacenaje}}\n- Servicios extraordinarios: {{servicios}}\n- Subtotal: {{subtotal}}\n- IVA: {{iva}}\n- Total General: {{total}}\n\nSaludos cordiales.'
  },
  {
    key: 'insurance_cut',
    label: 'Corte de Seguro',
    formats: [
      { id: 'pdf', label: 'PDF (.pdf)' },
      { id: 'xlsx', label: 'Excel (.xlsx)' },
      { id: 'csv', label: 'CSV (.csv)' }
    ],
    defaultFormats: ['pdf', 'xlsx'],
    variables: ['{{cliente}}', '{{titulo}}', '{{periodo}}', '{{fecha_corte}}', '{{almacen}}', '{{valor_asegurado}}', '{{prima}}', '{{iva}}', '{{total}}'],
    defaultSubject: 'Corte de Seguro {{periodo}} - {{almacen}}',
    defaultBody: 'Estimados,\n\nSe adjunta el cierre de inventario para póliza de seguro correspondiente a {{periodo}} ({{almacen}}), cliente {{cliente}}.\n\nResumen:\n- Valor asegurado: {{valor_asegurado}}\n- Prima neta: {{prima}}\n- IVA: {{iva}}\n- Total con IVA: {{total}}\n\nSaludos cordiales.'
  },
  {
    key: 'summary',
    label: 'Resumen de Actividad',
    formats: [
      { id: 'xlsx', label: 'Excel (.xlsx)' },
      { id: 'pdf', label: 'PDF (.pdf)' },
      { id: 'csv', label: 'CSV (.csv)' }
    ],
    defaultFormats: ['xlsx', 'pdf'],
    variables: ['{{cliente}}', '{{fecha_inicio}}', '{{fecha_fin}}', '{{almacenaje}}', '{{servicios}}', '{{subtotal}}', '{{iva}}', '{{total}}'],
    defaultSubject: 'Resumen de Actividad ({{fecha_inicio}} al {{fecha_fin}})',
    defaultBody: 'Estimados,\n\nSe adjunta el Resumen de Actividad ({{cliente}}) del {{fecha_inicio}} al {{fecha_fin}}.\n\nResumen:\n- Valoración inventario: {{almacenaje}}\n- Servicios extraordinarios: {{servicios}}\n- Subtotal: {{subtotal}}\n- IVA: {{iva}}\n- Gran Total: {{total}}\n\nSaludos cordiales.'
  },
  {
    key: 'movement',
    label: 'Nota de Movimiento (Envío / Recibido)',
    formats: [
      { id: 'pdf', label: 'PDF (.pdf)' },
      { id: 'word', label: 'Word (.doc)' }
    ],
    defaultFormats: ['pdf'],
    variables: ['{{tipo_nota}}', '{{referencia}}', '{{fecha}}', '{{unidades}}', '{{libras}}', '{{cestas}}'],
    defaultSubject: '{{tipo_nota}} - {{referencia}}',
    defaultBody: 'Estimados,\n\nSe adjunta el comprobante {{tipo_nota}} ({{referencia}}) con fecha {{fecha}}.\n\nTotales:\n- Unidades: {{unidades}}\n- Libras: {{libras}}\n- Cestas: {{cestas}}\n\nSaludos cordiales.'
  },
  {
    key: 'movements_list',
    label: 'Listado de Movimientos',
    formats: [
      { id: 'xlsx', label: 'Excel (.xlsx)' },
      { id: 'pdf', label: 'PDF (.pdf)' },
      { id: 'word', label: 'Word (.doc)' },
      { id: 'csv', label: 'CSV (.csv)' }
    ],
    defaultFormats: ['xlsx', 'pdf'],
    variables: ['{{cantidad}}', '{{rango}}', '{{unidades}}', '{{libras}}', '{{cestas}}'],
    defaultSubject: 'Reporte de Movimientos ({{cantidad}} registro(s))',
    defaultBody: 'Estimados,\n\nSe adjunta el reporte de movimientos filtrados ({{cantidad}} registro(s)).\nPeríodo: {{rango}}\n\nTotales:\n- Unidades: {{unidades}}\n- Libras: {{libras}}\n- Cestas: {{cestas}}\n\nSaludos cordiales.'
  }
];

export const getDocumentTemplateDef = (entityType) => (
  DOCUMENT_TEMPLATE_DEFS.find((d) => d.key === entityType) || null
);

const TEMPLATE_TOKEN_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

/**
 * Verifica si un texto o HTML contiene marcadores de plantilla sin reemplazar ({{clave}}).
 */
export const hasUnresolvedTemplateVariables = (text) => (
  /\{\{\s*[a-zA-Z0-9_]+\s*\}\}/.test(String(text ?? ''))
);

/**
 * Extrae las claves únicas de marcadores {{clave}} aún sin reemplazar.
 */
export const extractUnresolvedTemplateVariables = (text) => {
  const source = String(text ?? '');
  const keys = new Set();
  for (const match of source.matchAll(TEMPLATE_TOKEN_RE)) {
    if (match[1]) keys.add(match[1]);
  }
  return Array.from(keys);
};

const lookupTemplateVariable = (variables, lowerMap, key) => {
  if (Object.prototype.hasOwnProperty.call(variables, key) && variables[key] !== undefined && variables[key] !== null) {
    return variables[key];
  }
  const lowerVal = lowerMap.get(String(key).toLowerCase());
  if (lowerVal !== undefined && lowerVal !== null) {
    return lowerVal;
  }
  return undefined;
};

/**
 * Reemplaza marcadores {{clave}} en asunto o cuerpo de plantilla.
 */
export const renderEmailTemplate = (template, variables = {}) => {
  const source = String(template ?? '');
  if (!source || !variables || typeof variables !== 'object') return source;
  const lowerMap = new Map();
  for (const [k, v] of Object.entries(variables)) {
    if (v !== undefined && v !== null) {
      lowerMap.set(String(k).toLowerCase(), v);
    }
  }
  return source.replace(TEMPLATE_TOKEN_RE, (match, key) => {
    const val = lookupTemplateVariable(variables, lowerMap, key);
    return val !== undefined ? String(val) : match;
  });
};

const escapeBasicHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

/**
 * Reemplaza marcadores {{clave}} dentro de un fragmento HTML escapando los valores insertados.
 */
export const renderHtmlEmailTemplate = (html, variables = {}) => {
  const source = String(html ?? '');
  if (!source || !variables || typeof variables !== 'object') return source;
  const lowerMap = new Map();
  for (const [k, v] of Object.entries(variables)) {
    if (v !== undefined && v !== null) {
      lowerMap.set(String(k).toLowerCase(), v);
    }
  }
  return source.replace(TEMPLATE_TOKEN_RE, (match, key) => {
    const val = lookupTemplateVariable(variables, lowerMap, key);
    return val !== undefined ? escapeBasicHtml(String(val)) : match;
  });
};

const textToSimpleParagraphs = (text) => {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';
  return normalized
    .split(/\n{2,}/)
    .map((block) => `<p style="margin: 0 0 10px 0;">${escapeBasicHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
};

const CLIENT_EMAIL_REGEX = /^[^\s@<>(),;:"'[\]\\]+@[^\s@<>(),;:"'[\]\\]+\.[^\s@<>(),;:"'[\]\\]{2,}$/;

export const isValidClientEmail = (addr) => {
  const clean = String(addr || '').trim();
  return clean.length <= 254 && CLIENT_EMAIL_REGEX.test(clean);
};

/**
 * Extrae y clasifica múltiples correos desde texto libre (coma, punto y coma, saltos de línea,
 * espacios entre correos o formato "Nombre <correo@dominio.com>").
 */
export const splitRecipientTokens = (raw) => {
  if (raw === undefined || raw === null || raw === '') {
    return { validEmails: [], invalidTokens: [] };
  }
  const segments = Array.isArray(raw)
    ? raw.flatMap((item) => String(item ?? '').split(/[,;\r\n]+/))
    : String(raw).split(/[,;\r\n]+/);

  const candidates = [];
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (trimmed.includes('<') && trimmed.includes('>')) {
      const matches = Array.from(trimmed.matchAll(/<([^<>]+)>/g))
        .map((m) => m[1].trim())
        .filter(Boolean);
      if (matches.length > 0) {
        candidates.push(...matches);
        continue;
      }
    }
    if (/\s/.test(trimmed)) {
      const parts = trimmed.split(/\s+/).filter(Boolean);
      if (parts.length > 1 && parts.every((p) => p.includes('@'))) {
        candidates.push(...parts);
        continue;
      }
    }
    candidates.push(trimmed);
  }

  const seen = new Set();
  const validEmails = [];
  const invalidTokens = [];
  for (const cand of candidates) {
    if (isValidClientEmail(cand)) {
      const lower = cand.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        validEmails.push(cand);
      }
    } else {
      invalidTokens.push(cand);
    }
  }
  return { validEmails, invalidTokens };
};

/**
 * Agrega uno o varios correos electrónicos a una cadena separada por comas evitando duplicados (case-insensitive).
 */
export const mergeRecipientEmail = (currentValue, newEmail) => {
  const currentParsed = splitRecipientTokens(currentValue);
  const incomingParsed = splitRecipientTokens(newEmail);
  const seen = new Set(currentParsed.validEmails.map((e) => e.toLowerCase()));
  const merged = [...currentParsed.validEmails];

  for (const addr of incomingParsed.validEmails) {
    const lower = addr.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      merged.push(addr);
    }
  }

  // Si newEmail era un token simple aún sin formato pero llamado directamente, conservar comportamiento seguro
  if (incomingParsed.validEmails.length === 0 && String(newEmail || '').trim()) {
    const rawTarget = String(newEmail || '').trim();
    if (!seen.has(rawTarget.toLowerCase()) && isValidClientEmail(rawTarget)) {
      merged.push(rawTarget);
    }
  }

  return merged.join(', ');
};

/**
 * Resuelve destinatarios, asunto, cuerpo HTML, firma, formatos adjuntos y preferencias
 * siguiendo la precedencia: plantilla por documento > usuario > política global > fallback.
 */
export const resolveDocumentEmailDefaults = ({
  entityType = '',
  config = null,
  defaultToOverride = '',
  fallbackSubject = '',
  fallbackBody = '',
  variables = {},
  attachmentOptions = []
} = {}) => {
  const tpl = config?.templates?.[entityType] || {};
  const prefs = config?.preferences || {};
  const globalCfg = config?.globalSettings || {};

  const to = String(defaultToOverride || tpl.to || config?.default_to || '').trim();
  const cc = String(tpl.cc || config?.default_cc || '').trim();
  const bcc = String(tpl.bcc || config?.default_bcc || '').trim();

  const rawSubject = (tpl.subject && String(tpl.subject).trim()) ? tpl.subject : fallbackSubject;
  const rawBody = (tpl.body && String(tpl.body).trim()) ? tpl.body : fallbackBody;
  const subject = renderEmailTemplate(rawSubject, variables);
  const renderedBody = renderEmailTemplate(rawBody, variables);

  const signatureHtml = (config?.signature_html && String(config.signature_html).trim())
    ? String(config.signature_html).trim()
    : (config?.signature && String(config.signature).trim()
      ? `<p style="margin: 12px 0 0 0; color: #475569;">--<br>${escapeBasicHtml(config.signature).replace(/\r\n?|\n/g, '<br>')}</p>`
      : (globalCfg.defaultSignatureHtml && String(globalCfg.defaultSignatureHtml).trim()
        ? String(globalCfg.defaultSignatureHtml).trim()
        : (globalCfg.defaultSignature && String(globalCfg.defaultSignature).trim()
          ? `<p style="margin: 12px 0 0 0; color: #475569;">--<br>${escapeBasicHtml(globalCfg.defaultSignature).replace(/\r\n?|\n/g, '<br>')}</p>`
          : '')));

  const bodyHtml = `${textToSimpleParagraphs(renderedBody)}${signatureHtml ? `<div style="margin-top: 12px;">${signatureHtml}</div>` : ''}`;

  const saveToSent = typeof prefs.saveToSent === 'boolean'
    ? prefs.saveToSent
    : (typeof globalCfg.defaultSaveToSent === 'boolean' ? globalCfg.defaultSaveToSent : true);

  const autoIncludeTable = typeof tpl.includeTable === 'boolean'
    ? tpl.includeTable
    : Boolean(prefs.autoIncludeTable);

  const selectedIds = {};
  const tplFormats = Array.isArray(tpl.defaultFormats) && tpl.defaultFormats.length > 0
    ? new Set(tpl.defaultFormats)
    : null;
  (attachmentOptions || []).forEach((opt) => {
    selectedIds[opt.id] = tplFormats ? tplFormats.has(opt.id) : (opt.defaultChecked !== false);
  });

  return {
    to,
    cc,
    bcc,
    subject,
    bodyHtml,
    saveToSent,
    autoIncludeTable,
    selectedIds
  };
};

const OUTGOING_FOLDER_PATTERN = /(^|[./\s_-])(sent|sent items|sent messages|sent mail|enviados|elementos enviados|correos enviados|drafts|borradores)($|[./\s_-])/i;

/**
 * Determina si una carpeta IMAP corresponde a Enviados o Borradores.
 */
export const isOutgoingMailbox = (folderPath = '', mailboxes = [], sentFolderPref = '') => {
  const cleanFolder = String(folderPath || '').trim();
  if (!cleanFolder) return false;
  const lowerFolder = cleanFolder.toLowerCase();

  const cleanPref = String(sentFolderPref || '').trim().toLowerCase();
  if (cleanPref && lowerFolder === cleanPref) {
    return true;
  }

  const matchedBox = Array.isArray(mailboxes)
    ? mailboxes.find((mb) => String(mb?.path || '').trim().toLowerCase() === lowerFolder)
    : null;

  if (matchedBox?.specialUse === '\\Sent' || matchedBox?.specialUse === '\\Drafts') {
    return true;
  }

  if (OUTGOING_FOLDER_PATTERN.test(cleanFolder)) {
    return true;
  }

  if (matchedBox?.name && OUTGOING_FOLDER_PATTERN.test(String(matchedBox.name))) {
    return true;
  }

  return false;
};

/**
 * Formatea un participante `{ name, address }` mostrando nombre y dirección cuando difieren.
 */
export const formatEmailParty = (party) => {
  if (!party || typeof party !== 'object') return '';
  const name = String(party.name || '').trim();
  const address = String(party.address || '').trim();
  if (name && address && name.toLowerCase() !== address.toLowerCase()) {
    return `${name} <${address}>`;
  }
  return address || name || '';
};

/**
 * Construye las etiquetas principales de una fila de correo:
 * - En carpetas Sent / Drafts muestra "Para: <destinatarios>" (y "CC: ..." si aplica) + bandeja de origen.
 * - En Bandeja de Entrada muestra el remitente completo ("Nombre <correo>").
 */
export const formatMessageListSummary = (msg = {}, { isOutgoing = false, ownEmail = '' } = {}) => {
  const cleanOwn = String(ownEmail || '').trim().toLowerCase();
  const fromFormatted = formatEmailParty(msg.from) || 'Desconocido';
  const fromAddr = String(msg.from?.address || '').trim();
  const toList = Array.isArray(msg.to) ? msg.to.map(formatEmailParty).filter(Boolean) : [];
  const ccList = Array.isArray(msg.cc) ? msg.cc.map(formatEmailParty).filter(Boolean) : [];
  const bccList = Array.isArray(msg.bcc) ? msg.bcc.map(formatEmailParty).filter(Boolean) : [];

  if (isOutgoing) {
    let primaryLabel = 'Para: (Sin destinatario)';
    if (toList.length > 0) {
      primaryLabel = `Para: ${toList.join(', ')}`;
    } else if (ccList.length > 0) {
      primaryLabel = `CC: ${ccList.join(', ')}`;
    } else if (bccList.length > 0) {
      primaryLabel = `CCO: ${bccList.join(', ')}`;
    }

    const secondaryLabel = toList.length > 0 && ccList.length > 0
      ? `CC: ${ccList.join(', ')}`
      : '';
    const mailboxLabel = fromAddr || ownEmail || '';
    const tooltipParts = [
      primaryLabel,
      secondaryLabel,
      mailboxLabel ? `Bandeja de salida: ${mailboxLabel}` : ''
    ].filter(Boolean);

    return {
      primaryLabel,
      secondaryLabel,
      mailboxLabel,
      tooltip: tooltipParts.join('\n')
    };
  }

  const isSentByMeInOtherFolder = Boolean(cleanOwn && fromAddr.toLowerCase() === cleanOwn && toList.length > 0);
  const secondaryLabel = isSentByMeInOtherFolder ? `Para: ${toList.join(', ')}` : '';
  const tooltipParts = [fromFormatted, secondaryLabel].filter(Boolean);

  return {
    primaryLabel: fromFormatted,
    secondaryLabel,
    mailboxLabel: '',
    tooltip: tooltipParts.join('\n')
  };
};

/**
 * Resuelve destinatarios Para y CC al responder o responder a todos (incluyendo mensajes desde Sent).
 */
export const resolveReplyRecipients = (detail = {}, { ownEmail = '', replyAll = false } = {}) => {
  const cleanOwn = String(ownEmail || '').trim().toLowerCase();
  const fromAddr = String(detail?.from?.[0]?.address || '').trim();
  const replyToAddr = String(detail?.replyTo?.[0]?.address || '').trim();
  const isOwnSent = Boolean(cleanOwn && fromAddr.toLowerCase() === cleanOwn);

  const toAddrs = Array.isArray(detail?.to)
    ? detail.to.map((t) => String(t?.address || '').trim()).filter(Boolean)
    : [];
  const ccAddrs = Array.isArray(detail?.cc)
    ? detail.cc.map((c) => String(c?.address || '').trim()).filter(Boolean)
    : [];

  let primaryTo = '';
  if (isOwnSent && toAddrs.length > 0) {
    primaryTo = toAddrs.join(', ');
  } else {
    primaryTo = replyToAddr || fromAddr || toAddrs.join(', ');
  }

  if (!replyAll) {
    return { to: primaryTo, cc: '' };
  }

  const excluded = new Set(
    primaryTo
      .split(/[,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  if (cleanOwn) excluded.add(cleanOwn);

  const extraCc = [];
  for (const addr of [...toAddrs, ...ccAddrs]) {
    const lower = addr.toLowerCase();
    if (!excluded.has(lower)) {
      excluded.add(lower);
      extraCc.push(addr);
    }
  }

  return {
    to: primaryTo,
    cc: extraCc.join(', ')
  };
};

const STATUS_FALLBACK_MESSAGES = {
  400: 'Solicitud inválida. Revisa los datos ingresados.',
  401: 'Tu sesión ha expirado o fue cerrada. Inicia sesión nuevamente.',
  403: 'No tienes permisos suficientes para realizar esta operación.',
  404: 'El recurso solicitado no fue encontrado.',
  409: 'Conflicto con el estado actual de los datos.',
  413: 'El tamaño del mensaje o de los archivos adjuntos excede el límite permitido por el servidor.',
  429: 'Demasiadas solicitudes seguidas. Espera unos segundos e intenta de nuevo.',
  502: 'El servidor de correo no respondió a tiempo (HTTP 502). Intenta nuevamente.',
  503: 'El servicio no está disponible temporalmente (HTTP 503).',
  504: 'Tiempo de espera agotado al comunicar con el servidor de correo (HTTP 504).'
};

/**
 * Parsea de forma segura una respuesta HTTP JSON sin lanzar SyntaxError cuando un proxy/CDN devuelve HTML o texto plano.
 */
export const safeReadJson = async (res, fallbackError = '') => {
  if (!res) {
    return { error: fallbackError || 'Sin respuesta del servidor.', _nonJson: true };
  }
  try {
    if (typeof res.text === 'function') {
      const raw = await res.text();
      const trimmed = String(raw || '').trim();
      if (!trimmed) {
        if (res.ok) return {};
        return {
          error: STATUS_FALLBACK_MESSAGES[res.status] || fallbackError || `Error del servidor (HTTP ${res.status || 500}).`,
          _nonJson: true
        };
      }
      try {
        const parsed = JSON.parse(trimmed);
        return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
      } catch {
        return {
          error: STATUS_FALLBACK_MESSAGES[res.status] || fallbackError || `Respuesta inesperada del servidor (HTTP ${res.status || 500}).`,
          _nonJson: true
        };
      }
    }
    if (typeof res.json === 'function') {
      const data = await res.json();
      return data && typeof data === 'object' ? data : {};
    }
  } catch {
    // Fallback controlado abajo
  }
  return {
    error: STATUS_FALLBACK_MESSAGES[res?.status] || fallbackError || `Error al procesar respuesta (HTTP ${res?.status || 500}).`,
    _nonJson: true
  };
};

/**
 * Wrapper HTTP centralizado para el módulo de correo:
 * - Inyecta JWT Bearer automáticamente
 * - Fuerza cache: 'no-store' para evitar respuestas obsoletas
 * - Dispara cierre limpio de sesión ('auth:unauthorized') ante HTTP 401 igual que apiFetch
 */
export const emailApiFetch = async (url, options = {}) => {
  const {
    includeJson = false,
    headers = {},
    fetchImpl,
    ...rest
  } = options;

  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('inv_token') : null;
  const mergedHeaders = {
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...headers
  };

  const runner = fetchImpl || globalThis.fetch;
  const response = await runner(url, {
    cache: 'no-store',
    ...rest,
    headers: mergedHeaders
  });

  if (response?.status === 401 && !String(url || '').includes('/auth/login')) {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem('inv_token');
        localStorage.removeItem('inv_current_user');
        localStorage.removeItem('inv_session_id');
      } catch {
        // noop
      }
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    }
  }

  return response;
};

export const CLIENT_ATTACHMENT_CACHE_MAX_ENTRIES = 6;
export const CLIENT_ATTACHMENT_CACHE_MAX_BYTES = 24 * 1024 * 1024; // 24 MB máx en RAM cliente

/**
 * Almacena un Uint8Array en un Map LRU respetando tanto cantidad máxima de archivos como presupuesto total de bytes en RAM.
 */
export const storeBoundedBytesCache = (
  cacheMap,
  key,
  bytes,
  {
    maxEntries = CLIENT_ATTACHMENT_CACHE_MAX_ENTRIES,
    maxTotalBytes = CLIENT_ATTACHMENT_CACHE_MAX_BYTES
  } = {}
) => {
  if (!(cacheMap instanceof Map) || !key || !(bytes instanceof Uint8Array)) return false;
  if (bytes.byteLength > maxTotalBytes) return false;

  if (cacheMap.has(key)) {
    cacheMap.delete(key);
  }

  const getTotalBytes = () => {
    let sum = 0;
    for (const val of cacheMap.values()) {
      sum += Number(val?.byteLength || 0);
    }
    return sum;
  };

  while (
    cacheMap.size >= maxEntries ||
    (getTotalBytes() + bytes.byteLength) > maxTotalBytes
  ) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey === undefined) break;
    cacheMap.delete(oldestKey);
  }

  cacheMap.set(key, bytes);
  return true;
};

/**
 * Elimina del Map de caché en memoria todos los adjuntos pertenecientes a un mensaje (folder + uid).
 */
export const purgeBytesCacheForMessage = (cacheMap, folder, uid) => {
  if (!(cacheMap instanceof Map)) return 0;
  const prefix = `${String(folder || 'INBOX')}::${String(uid ?? '')}::`;
  let removed = 0;
  for (const key of Array.from(cacheMap.keys())) {
    if (String(key).startsWith(prefix)) {
      cacheMap.delete(key);
      removed += 1;
    }
  }
  return removed;
};

const SAFE_CID_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp'
]);

/**
 * Resuelve referencias `<img src="cid:...">` en correos recibidos reemplazándolas por
 * data URIs seguras provenientes de los adjuntos inline del mensaje (con fallback por nombre).
 */
export const resolveInlineCidImages = (rawHtml, attachments = []) => {
  const html = String(rawHtml || '');
  if (!html || !/cid:/i.test(html) || !Array.isArray(attachments) || attachments.length === 0) {
    return html;
  }

  const cidMap = new Map();
  for (const att of attachments) {
    if (!att || !att.contentBase64) continue;
    const rawMime = String(att.contentType || '').split(';')[0].trim().toLowerCase();
    const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!SAFE_CID_IMAGE_MIMES.has(mime)) continue;
    const dataUri = `data:${mime};base64,${String(att.contentBase64).replace(/\s+/g, '')}`;

    if (att.contentId) {
      const cleanCid = String(att.contentId).trim().replace(/^<|>$/g, '').toLowerCase();
      if (cleanCid) {
        cidMap.set(cleanCid, dataUri);
        const atIdx = cleanCid.indexOf('@');
        if (atIdx > 0) cidMap.set(cleanCid.slice(0, atIdx), dataUri);
      }
    }
    if (att.filename) {
      const cleanName = String(att.filename).trim().toLowerCase();
      if (cleanName && !cidMap.has(cleanName)) {
        cidMap.set(cleanName, dataUri);
      }
    }
  }

  if (cidMap.size === 0) return html;

  return html.replace(/\bsrc\s*=\s*(?:"cid:([^"]+)"|'cid:([^']+)')/gi, (match, dCid, sCid) => {
    const rawRef = String(dCid ?? sCid ?? '').trim().replace(/^<|>$/g, '').toLowerCase();
    const resolved = cidMap.get(rawRef) || cidMap.get(rawRef.split('@')[0]);
    if (!resolved) return match;
    return `src="${resolved}"`;
  });
};

/**
 * Convierte un Uint8Array en cadena Base64 sin desbordar la pila (válido para archivos grandes en reenvío).
 */
export const uint8ArrayToBase64 = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return '';
  if (typeof globalThis.Buffer !== 'undefined') {
    return globalThis.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
};

const EMAIL_DRAFT_PREFIX = 'inv_email_draft_v1_';
const MAX_EMAIL_DRAFT_CHARS = 250000;

export const loadEmailDraft = (userId) => {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${EMAIL_DRAFT_PREFIX}${userId || 'anon'}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const hasContent = Boolean(
      String(parsed.to || '').trim() ||
      String(parsed.cc || '').trim() ||
      String(parsed.subject || '').trim() ||
      String(parsed.bodyHtml || '').replace(/<[^>]+>/g, '').trim()
    );
    return hasContent ? parsed : null;
  } catch {
    return null;
  }
};

const stripOversizedInlineImagesForDraft = (html) => String(html || '').replace(
  /<img\b[^>]*\bsrc\s*=\s*(?:"data:image\/[^"]+"|'data:image\/[^']+')[^>]*>/gi,
  '<p style="color:#64748b;font-size:12px;">[Imagen incrustada omitida en borrador local por tamaño]</p>'
);

export const saveEmailDraftDetailed = (userId, draft) => {
  if (typeof localStorage === 'undefined' || !draft || typeof draft !== 'object') {
    return { ok: false, reason: 'unavailable' };
  }
  try {
    let safeBodyHtml = String(draft.bodyHtml || '');
    if (safeBodyHtml.length > MAX_EMAIL_DRAFT_CHARS) {
      safeBodyHtml = stripOversizedInlineImagesForDraft(safeBodyHtml);
    }
    if (safeBodyHtml.length > MAX_EMAIL_DRAFT_CHARS) {
      // Evitar truncar HTML en medio de una etiqueta: convertir a párrafos de texto seguro dentro del límite
      const plainFallback = safeBodyHtml
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_EMAIL_DRAFT_CHARS - 200);
      safeBodyHtml = textToSimpleParagraphs(plainFallback);
    }

    const payload = {
      to: String(draft.to || '').slice(0, 1000),
      cc: String(draft.cc || '').slice(0, 1000),
      bcc: String(draft.bcc || '').slice(0, 1000),
      subject: String(draft.subject || '').slice(0, 300),
      bodyHtml: safeBodyHtml,
      updatedAt: new Date().toISOString()
    };
    const hasMeaningful = Boolean(
      payload.to.trim() ||
      payload.cc.trim() ||
      payload.bcc.trim() ||
      payload.subject.trim() ||
      payload.bodyHtml.replace(/<[^>]+>/g, '').trim()
    );
    const key = `${EMAIL_DRAFT_PREFIX}${userId || 'anon'}`;
    if (!hasMeaningful) {
      localStorage.removeItem(key);
      return { ok: false, reason: 'empty' };
    }
    localStorage.setItem(key, JSON.stringify(payload));
    return { ok: true, reason: 'saved', updatedAt: payload.updatedAt };
  } catch (err) {
    const isQuota = err?.name === 'QuotaExceededError' || err?.code === 22 || err?.code === 1014;
    return { ok: false, reason: isQuota ? 'quota' : 'error' };
  }
};

export const saveEmailDraft = (userId, draft) => saveEmailDraftDetailed(userId, draft).ok;

export const clearEmailDraft = (userId) => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(`${EMAIL_DRAFT_PREFIX}${userId || 'anon'}`);
  } catch {
    // noop
  }
};

const AVATAR_PALETTE = [
  { bg: '#0f766e', fg: '#ffffff' }, // Teal Constructia
  { bg: '#0369a1', fg: '#ffffff' }, // Ocean Blue
  { bg: '#15803d', fg: '#ffffff' }, // Forest Green
  { bg: '#4338ca', fg: '#ffffff' }, // Indigo
  { bg: '#b45309', fg: '#ffffff' }, // Warm Amber
  { bg: '#be123c', fg: '#ffffff' }, // Crimson Rose
  { bg: '#6d28d9', fg: '#ffffff' }, // Royal Purple
  { bg: '#0e7490', fg: '#ffffff' }  // Cyan Slate
];

/**
 * Calcula iniciales (1-2 letras) y color determinista para el avatar circular de un remitente/destinatario.
 */
export const getEmailAvatarMeta = (partyOrLabel) => {
  let rawName = '';
  let rawAddr = '';
  if (partyOrLabel && typeof partyOrLabel === 'object') {
    rawName = String(partyOrLabel.name || '').trim();
    rawAddr = String(partyOrLabel.address || partyOrLabel.email || '').trim();
  } else if (partyOrLabel !== null && partyOrLabel !== undefined) {
    rawName = String(partyOrLabel).trim();
  }

  const cleanLabel = rawName
    .replace(/^(?:Para|CC|CCO|De):\s*/i, '')
    .replace(/<[^>]+>/g, '')
    .replace(/["'()]/g, '')
    .trim();

  const sourceForInitials = cleanLabel || rawAddr.split('@')[0] || '?';
  const words = sourceForInitials
    .split(/[\s._-]+/)
    .map((w) => w.replace(/[^a-zA-Z0-9ÁÉÍÓÚáéíóúÑñÜü]/g, ''))
    .filter(Boolean);

  let initials = '?';
  if (words.length >= 2) {
    const firstChar = Array.from(words[0])[0] || '';
    const secondChar = Array.from(words[1])[0] || '';
    initials = `${firstChar}${secondChar}`.toUpperCase() || '?';
  } else if (words.length === 1) {
    initials = Array.from(words[0]).slice(0, 2).join('').toUpperCase() || '?';
  }

  const hashSeed = (rawAddr || sourceForInitials).toLowerCase();
  let hash = 0;
  for (let i = 0; i < hashSeed.length; i += 1) {
    hash = ((hash << 5) - hash) + hashSeed.charCodeAt(i);
    hash |= 0;
  }
  const palette = AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];

  return {
    initials,
    bg: palette.bg,
    fg: palette.fg
  };
};

const SHORT_MONTHS_ES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/**
 * Formatea una fecha de correo de forma compacta y legible (Hoy -> hora, Ayer -> "Ayer", mismo año -> "24 dic", anterior -> "24/12/25").
 */
export const formatRelativeEmailDate = (iso, nowDate = new Date()) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);

  const now = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();

  if (sameDay) {
    return d.toLocaleTimeString('es-SV', { hour: '2-digit', minute: '2-digit' });
  }

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday = d.getFullYear() === yesterday.getFullYear()
    && d.getMonth() === yesterday.getMonth()
    && d.getDate() === yesterday.getDate();

  if (isYesterday) {
    return 'Ayer';
  }

  if (d.getFullYear() === now.getFullYear()) {
    return `${String(d.getDate()).padStart(2, '0')} ${SHORT_MONTHS_ES[d.getMonth()]}`;
  }

  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String(d.getFullYear()).slice(-2);
  return `${dd}/${mm}/${yy}`;
};

export const EMAIL_SORT_OPTIONS = [
  { id: 'date_desc', label: 'Más recientes' },
  { id: 'date_asc', label: 'Más antiguos' },
  { id: 'unread_first', label: 'No leídos primero' },
  { id: 'sender_asc', label: 'Remitente (A–Z)' },
  { id: 'subject_asc', label: 'Asunto (A–Z)' },
  { id: 'size_desc', label: 'Tamaño (mayor)' }
];

/**
 * Ordena una lista de mensajes de bandeja sin mutar el arreglo original.
 */
export const sortEmailMessages = (messages = [], sortBy = 'date_desc', { isOutgoing = false } = {}) => {
  if (!Array.isArray(messages) || messages.length <= 1) {
    return Array.isArray(messages) ? [...messages] : [];
  }
  const getTime = (m) => {
    const t = m?.date ? new Date(m.date).getTime() : 0;
    return Number.isNaN(t) ? 0 : t;
  };
  const getPartySortKey = (m) => {
    if (isOutgoing && Array.isArray(m?.to) && m.to.length > 0) {
      return String(m.to[0]?.name || m.to[0]?.address || '').toLowerCase();
    }
    return String(m?.from?.name || m?.from?.address || '').toLowerCase();
  };

  return [...messages].sort((a, b) => {
    switch (sortBy) {
      case 'date_asc':
        return getTime(a) - getTime(b);
      case 'unread_first': {
        const aUnread = a?.isSeen ? 1 : 0;
        const bUnread = b?.isSeen ? 1 : 0;
        if (aUnread !== bUnread) return aUnread - bUnread;
        return getTime(b) - getTime(a);
      }
      case 'sender_asc': {
        const cmp = getPartySortKey(a).localeCompare(getPartySortKey(b), 'es');
        return cmp !== 0 ? cmp : getTime(b) - getTime(a);
      }
      case 'subject_asc': {
        const cmp = String(a?.subject || '').toLowerCase().localeCompare(String(b?.subject || '').toLowerCase(), 'es');
        return cmp !== 0 ? cmp : getTime(b) - getTime(a);
      }
      case 'size_desc': {
        const diff = Number(b?.size || 0) - Number(a?.size || 0);
        return diff !== 0 ? diff : getTime(b) - getTime(a);
      }
      case 'date_desc':
      default:
        return getTime(b) - getTime(a);
    }
  });
};

/**
 * Extrae las carpetas principales (Recibidos, Enviados, Borradores, Papelera) para chips de acceso rápido en 1 clic.
 */
export const getQuickMailboxTabs = (mailboxes = []) => {
  if (!Array.isArray(mailboxes) || mailboxes.length === 0) {
    return [{ path: 'INBOX', label: 'Recibidos', kind: 'inbox', unseen: 0 }];
  }

  const findBy = (specialUse, regex) => (
    mailboxes.find((mb) => mb?.specialUse === specialUse)
    || mailboxes.find((mb) => regex.test(String(mb?.path || '')) || regex.test(String(mb?.name || '')))
  );

  const defs = [
    { kind: 'inbox', label: 'Recibidos', box: findBy('\\Inbox', /^(inbox|bandeja de entrada)$/i) || mailboxes[0] },
    { kind: 'sent', label: 'Enviados', box: findBy('\\Sent', /(^|[./\s_-])(sent|enviados|sent items|sent mail|elementos enviados|correos enviados)($|[./\s_-])/i) },
    { kind: 'drafts', label: 'Borradores', box: findBy('\\Drafts', /(^|[./\s_-])(drafts|borradores)($|[./\s_-])/i) },
    { kind: 'trash', label: 'Papelera', box: findBy('\\Trash', /(^|[./\s_-])(trash|papelera|deleted|elementos eliminados|basura|bin)($|[./\s_-])/i) }
  ];

  const seen = new Set();
  const out = [];
  for (const def of defs) {
    if (!def.box?.path) continue;
    const key = String(def.box.path).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path: def.box.path,
      label: def.label,
      kind: def.kind,
      unseen: Math.max(0, Number(def.box.unseen || 0))
    });
  }
  return out;
};
