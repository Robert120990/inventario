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

export const CONTACT_CATEGORIES = ['Cliente', 'Facturación', 'Seguros', 'Logística', 'Interno'];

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
    defaultSubject: 'Corte Diario: {{titulo}} ({{fecha_inicio}} al {{fecha_fin}})',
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

/**
 * Reemplaza marcadores {{clave}} en asunto o cuerpo de plantilla.
 */
export const renderEmailTemplate = (template, variables = {}) => {
  const source = String(template ?? '');
  if (!source || !variables || typeof variables !== 'object') return source;
  return source.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(variables, key) && variables[key] !== undefined && variables[key] !== null) {
      return String(variables[key]);
    }
    return match;
  });
};

const escapeBasicHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const textToSimpleParagraphs = (text) => {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';
  return normalized
    .split(/\n{2,}/)
    .map((block) => `<p style="margin: 0 0 10px 0;">${escapeBasicHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
};

/**
 * Agrega un correo electrónico a una cadena separada por comas evitando duplicados (case-insensitive).
 */
export const mergeRecipientEmail = (currentValue, newEmail) => {
  const target = String(newEmail || '').trim();
  if (!target) return String(currentValue || '').trim();
  const list = String(currentValue || '')
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const exists = list.some((addr) => addr.toLowerCase() === target.toLowerCase());
  if (!exists) list.push(target);
  return list.join(', ');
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
