import DOMPurify from 'dompurify';

export const MAX_EMAIL_ATTACHMENTS = 10;
export const MAX_EMAIL_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

export const BLOCKED_ATTACHMENT_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.sh', '.ps1', '.js', '.mjs', '.cjs',
  '.msi', '.vbs', '.scr', '.com', '.pif', '.jar', '.hta',
  '.html', '.htm', '.svg', '.xhtml', '.lnk', '.iso', '.chm',
  '.dll', '.docm', '.xlsm', '.pptm', '.reg', '.wsf', '.wsh'
]);

const ALLOWED_EMAIL_CSS_PROPERTIES = new Set([
  'color', 'background-color', 'background',
  'font', 'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant',
  'line-height', 'letter-spacing', 'word-spacing',
  'text-align', 'text-decoration', 'text-decoration-line', 'text-decoration-color',
  'text-indent', 'text-transform', 'white-space', 'word-break', 'overflow-wrap', 'vertical-align',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-color', 'border-width', 'border-style', 'border-radius', 'border-collapse', 'border-spacing',
  'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
  'display', 'list-style', 'list-style-type', 'opacity', 'box-sizing', 'table-layout',
  'overflow', 'overflow-x', 'overflow-y'
]);

const SAFE_EMAIL_DISPLAY_VALUES = new Set([
  'block', 'inline', 'inline-block', 'table', 'table-row', 'table-cell',
  'table-header-group', 'table-row-group', 'table-footer-group',
  'flex', 'inline-flex', 'list-item', 'none'
]);

const SAFE_EMAIL_BG_COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\([^()]{1,40}\)|[a-z]{3,24}|transparent)$/i;

/**
 * Filtra declaraciones CSS inline contra una lista blanca estricta segura para correo,
 * bloqueando position, z-index, top/left/right/bottom/inset, background-image/url(), expression, behavior y escapes CSS.
 */
export const sanitizeEmailInlineStyle = (rawStyle = '') => {
  const src = String(rawStyle || '').trim();
  if (!src) return '';
  const safeDecls = [];
  for (const part of src.split(';')) {
    const colonIdx = part.indexOf(':');
    if (colonIdx <= 0) continue;
    const prop = part.slice(0, colonIdx).trim().toLowerCase();
    const val = part.slice(colonIdx + 1).trim();
    if (!prop || !val) continue;
    if (!ALLOWED_EMAIL_CSS_PROPERTIES.has(prop)) continue;
    if (/\\|\/\*|\*\/|@import|expression\s*\(|behavior\s*:|-moz-binding|javascript\s*:|vbscript\s*:|url\s*\(|data\s*:|var\s*\(|[<>{}]/i.test(val)) {
      continue;
    }
    if (prop === 'background' && !SAFE_EMAIL_BG_COLOR_RE.test(val)) {
      continue;
    }
    if (prop === 'display' && !SAFE_EMAIL_DISPLAY_VALUES.has(val.toLowerCase())) {
      continue;
    }
    safeDecls.push(`${prop}: ${val}`);
  }
  return safeDecls.join('; ');
};

/**
 * Sanitiza HTML de correo usando DOMPurify junto con hooks seguros de lista blanca CSS inline
 * y protección rel="noopener noreferrer" en enlaces.
 */
export const sanitizeEmailHtmlWithDomPurify = (rawHtml, purifyConfig = {}, domPurify = DOMPurify) => {
  const source = String(rawHtml || '');
  if (!source) return '';
  if (!domPurify || typeof domPurify.sanitize !== 'function') {
    return source;
  }

  const hasHooks = typeof domPurify.addHook === 'function' && typeof domPurify.removeHook === 'function';
  if (hasHooks) {
    domPurify.addHook('uponSanitizeAttribute', (_node, data) => {
      if (data && String(data.attrName || '').toLowerCase() === 'style') {
        const cleaned = sanitizeEmailInlineStyle(data.attrValue || '');
        if (!cleaned) {
          data.keepAttr = false;
        } else {
          data.attrValue = cleaned;
        }
      }
    });
    domPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node && String(node.tagName || '').toUpperCase() === 'A' && node.hasAttribute?.('href')) {
        node.setAttribute('rel', 'noopener noreferrer');
        node.setAttribute('target', '_blank');
      }
    });
  }

  try {
    return domPurify.sanitize(source, purifyConfig);
  } finally {
    if (hasHooks) {
      try { domPurify.removeHook('uponSanitizeAttribute'); } catch { /* noop */ }
      try { domPurify.removeHook('afterSanitizeAttributes'); } catch { /* noop */ }
    }
  }
};

const CLIPBOARD_PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col', 'caption',
    'p', 'div', 'span', 'br', 'strong', 'b', 'em', 'i', 'u', 's',
    'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'pre', 'code', 'hr',
    'a', 'img'
  ],
  ALLOWED_ATTR: [
    'style', 'colspan', 'rowspan', 'align', 'valign', 'width', 'height',
    'border', 'cellpadding', 'cellspacing', 'href', 'target', 'rel', 'src', 'alt'
  ],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|data:image\/(?:png|jpeg|jpg|gif|webp);base64,)/i
};

const DEFAULT_TABLE_STYLE = 'border-collapse: collapse; width: auto; max-width: 100%; font-size: 13px; color: #1e293b; margin: 8px 0; border: 1px solid #cbd5e1;';
const DEFAULT_TH_STYLE = 'border: 1px solid #cbd5e1; padding: 6px 9px; background-color: #f1f5f9; color: #0f172a; font-weight: 700; text-align: left; vertical-align: top;';
const DEFAULT_TD_STYLE = 'border: 1px solid #cbd5e1; padding: 6px 9px; color: #1e293b; vertical-align: top;';

export const EMAIL_FONT_SIZES = [
  { label: '10 px', value: '10px' },
  { label: '11 px', value: '11px' },
  { label: '12 px', value: '12px' },
  { label: '13 px', value: '13px' },
  { label: '14 px', value: '14px' },
  { label: '16 px', value: '16px' },
  { label: '18 px', value: '18px' },
  { label: '20 px', value: '20px' },
  { label: '24 px', value: '24px' },
  { label: '28 px', value: '28px' },
  { label: '32 px', value: '32px' }
];

export const EMAIL_FONT_FAMILIES = [
  { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
  { label: 'Calibri', value: 'Calibri, Arial, sans-serif' },
  { label: 'Verdana', value: 'Verdana, Geneva, sans-serif' },
  { label: 'Tahoma', value: 'Tahoma, Geneva, sans-serif' },
  { label: 'Trebuchet MS', value: '"Trebuchet MS", Arial, sans-serif' },
  { label: 'Georgia', value: 'Georgia, serif' },
  { label: 'Times New Roman', value: '"Times New Roman", Times, serif' },
  { label: 'Courier New', value: '"Courier New", Courier, monospace' }
];

const LEGACY_FONT_SIZE_MAP = {
  '1': '10px',
  '2': '12px',
  '3': '14px',
  '4': '16px',
  '5': '20px',
  '6': '24px',
  '7': '32px'
};

/**
 * Convierte etiquetas HTML obsoletas <font size/face/color> generadas por contentEditable
 * en <span style="..."> compatibles con todos los clientes de correo modernos.
 */
export const convertLegacyFontTagsToSpans = (rawHtml, { overrideSizeSeven = null } = {}) => {
  let html = String(rawHtml ?? '');
  if (!html || !/<font\b/i.test(html)) return html;

  for (let pass = 0; pass < 6 && /<font\b/i.test(html); pass += 1) {
    html = html.replace(/<font\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/font>/gi, (_full, attrs, inner) => {
      const styles = [];
      const existingStyleMatch = attrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (existingStyleMatch) {
        const rawStyle = sanitizeEmailInlineStyle(existingStyleMatch[1] ?? existingStyleMatch[2] ?? '').replace(/;+\s*$/, '');
        if (rawStyle) styles.push(rawStyle);
      }

      const sizeMatch = attrs.match(/\bsize\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (sizeMatch) {
        const sizeKey = String(sizeMatch[1] ?? sizeMatch[2] ?? sizeMatch[3] ?? '').trim();
        const mappedSize = (sizeKey === '7' && overrideSizeSeven)
          ? overrideSizeSeven
          : (LEGACY_FONT_SIZE_MAP[sizeKey] || null);
        if (mappedSize) {
          styles.push(`font-size: ${mappedSize}`);
        }
      }

      const faceMatch = attrs.match(/\bface\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (faceMatch) {
        const faceVal = String(faceMatch[1] ?? faceMatch[2] ?? faceMatch[3] ?? '')
          .split(';')[0]
          .replace(/["';<>:]/g, '')
          .trim();
        if (faceVal) {
          styles.push(`font-family: ${faceVal}`);
        }
      }

      const colorMatch = attrs.match(/\bcolor\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (colorMatch) {
        const colorVal = String(colorMatch[1] ?? colorMatch[2] ?? colorMatch[3] ?? '')
          .split(';')[0]
          .replace(/["';<>:]/g, '')
          .trim();
        if (colorVal && SAFE_EMAIL_BG_COLOR_RE.test(colorVal)) {
          styles.push(`color: ${colorVal}`);
        }
      }

      const styleAttr = styles.length > 0 ? ` style="${styles.join('; ')};"` : '';
      return `<span${styleAttr}>${inner}</span>`;
    });
  }

  return html;
};

export const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const decodeBasicEntities = (value) => String(value ?? '')
  .replace(/&nbsp;/gi, ' ')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .replace(/&amp;/gi, '&');

/**
 * Convierte texto plano en HTML seguro con párrafos y saltos de línea.
 */
export const plainTextToHtml = (text) => {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';
  return normalized
    .split(/\n{2,}/)
    .map((block) => `<p style="margin: 0 0 10px 0;">${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
};

/**
 * Convierte HTML de correo (incluyendo tablas) a texto plano legible.
 */
export const htmlToPlainText = (html) => {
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
    .replace(/<[^>]+>/g, '');

  out = decodeBasicEntities(out)
    .replace(/\t+\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return out.trim();
};

/**
 * Convierte texto tabular separado por tabuladores (TSV, p. ej. copiado de Excel/Sheets/CSV)
 * en una tabla HTML estilizada inline. Devuelve null si el texto no es tabular.
 */
export const tsvTextToHtmlTable = (plainText) => {
  const normalized = String(plainText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized || !normalized.includes('\t')) return null;

  const rawLines = normalized.split('\n').filter((line) => line.trim().length > 0);
  if (rawLines.length < 2) return null;

  const parsedRows = rawLines.map((line) => line.split('\t'));
  const hasMultiCols = parsedRows.filter((row) => row.length >= 2).length >= 2;
  if (!hasMultiCols) return null;

  const maxCols = parsedRows.reduce((max, row) => Math.max(max, row.length), 0);
  if (maxCols < 2) return null;

  const headCells = Array.from({ length: maxCols }, (_, i) => (
    `<th style="${DEFAULT_TH_STYLE}">${escapeHtml(parsedRows[0][i] ?? '') || '&nbsp;'}</th>`
  )).join('');

  const bodyRows = parsedRows.slice(1).map((row) => {
    const cells = Array.from({ length: maxCols }, (_, i) => (
      `<td style="${DEFAULT_TD_STYLE}">${escapeHtml(row[i] ?? '') || '&nbsp;'}</td>`
    )).join('');
    return `<tr>${cells}</tr>`;
  }).join('');

  return `<table style="${DEFAULT_TABLE_STYLE}"><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table><p><br></p>`;
};

/**
 * Genera una tabla HTML editable vacía con el número de filas y columnas indicado.
 */
export const buildEditableTableHtml = (rows = 3, cols = 3) => {
  const safeRows = Math.min(Math.max(Number.parseInt(String(rows), 10) || 3, 1), 15);
  const safeCols = Math.min(Math.max(Number.parseInt(String(cols), 10) || 3, 1), 10);

  const headerCells = Array.from({ length: safeCols }, (_, c) => (
    `<th style="${DEFAULT_TH_STYLE}">Columna ${c + 1}</th>`
  )).join('');

  const bodyRowCount = Math.max(1, safeRows - 1);
  const bodyRows = Array.from({ length: bodyRowCount }, () => {
    const tds = Array.from({ length: safeCols }, () => (
      `<td style="${DEFAULT_TD_STYLE}">&nbsp;</td>`
    )).join('');
    return `<tr>${tds}</tr>`;
  }).join('');

  return `<table style="${DEFAULT_TABLE_STYLE}"><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table><p><br></p>`;
};

const ensureInlineStyleOnTag = (attrs, defaultStyle) => {
  const styleMatch = attrs.match(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (!styleMatch) {
    return `${attrs} style="${defaultStyle}"`;
  }
  const existing = (styleMatch[1] ?? styleMatch[2] ?? '').trim();
  const mergedParts = [];
  if (!/border-collapse/i.test(existing) && defaultStyle.includes('border-collapse')) {
    mergedParts.push('border-collapse: collapse');
  }
  if (!/\bborder\s*:/i.test(existing) && /border:\s*1px/i.test(defaultStyle)) {
    mergedParts.push('border: 1px solid #cbd5e1');
  }
  if (!/\bpadding\s*:/i.test(existing) && /padding:/i.test(defaultStyle)) {
    mergedParts.push('padding: 6px 9px');
  }
  if (!existing) {
    return attrs.replace(styleMatch[0], ` style="${defaultStyle}"`);
  }
  const finalStyle = mergedParts.length > 0
    ? `${mergedParts.join('; ')}; ${existing}`
    : existing;
  return attrs.replace(styleMatch[0], ` style="${finalStyle}"`);
};

/**
 * Limpia metadatos/comentarios basura de Excel/Word/Office y aplica estilos inline seguros a tablas.
 */
export const normalizeEmailTableHtml = (rawHtml) => {
  let clean = String(rawHtml ?? '');
  if (!clean) return '';

  const bodyMatch = clean.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    clean = bodyMatch[1];
  }

  clean = clean
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<xml[\s\S]*?<\/xml>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<(meta|link|base|title)\b[^>]*>/gi, '')
    .replace(/<\/?(html|head|body|o:[^>]*|v:[^>]*|w:[^>]*|m:[^>]*)\b[^>]*>/gi, '')
    .replace(/\sclass\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\sxmlns(?::[a-z0-9-]+)?\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s(?:mso-[a-z-]+|tab-stops)\s*:[^;"']*;?/gi, '');

  clean = convertLegacyFontTagsToSpans(clean);

  clean = clean.replace(/<table\b([^>]*)>/gi, (_, attrs) => (
    `<table${ensureInlineStyleOnTag(attrs, DEFAULT_TABLE_STYLE)}>`
  ));
  clean = clean.replace(/<th\b([^>]*)>/gi, (_, attrs) => (
    `<th${ensureInlineStyleOnTag(attrs, DEFAULT_TH_STYLE)}>`
  ));
  clean = clean.replace(/<td\b([^>]*)>/gi, (_, attrs) => (
    `<td${ensureInlineStyleOnTag(attrs, DEFAULT_TD_STYLE)}>`
  ));

  return clean.trim();
};

/**
 * Envuelve el fragmento HTML del editor en un contenedor estándar compatible con clientes de correo.
 */
export const wrapEmailHtmlDocument = (innerHtml) => {
  const content = convertLegacyFontTagsToSpans(String(innerHtml ?? '').trim()).replace(/\u200B/g, '');
  if (!content) return '';
  return `<div style="font-family: Arial, Helvetica, sans-serif; font-size: 14px; color: #1e293b; line-height: 1.55;">${content}</div>`;
};

/**
 * Copia simultáneamente una tabla HTML enriquecida (para Correo, Word, Excel) y su equivalente TSV
 * (para pegar celdas exactas en Excel / Google Sheets) en el portapapeles del navegador.
 */
export const copyRichTableToClipboard = async ({ html = '', plainText = '' } = {}) => {
  const rawCleanHtml = String(html || '').trim();
  const cleanHtml = rawCleanHtml
    ? sanitizeEmailHtmlWithDomPurify(rawCleanHtml, CLIPBOARD_PURIFY_CONFIG)
    : '';
  const cleanText = String(plainText || '').trim() || htmlToPlainText(cleanHtml || rawCleanHtml);
  if (!cleanHtml && !cleanText) {
    return { ok: false, error: 'No hay datos disponibles para copiar.' };
  }

  const fullHtmlDoc = `<!doctype html><html><head><meta charset="utf-8"></head><body>${cleanHtml}</body></html>`;

  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    if (cleanHtml && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
      try {
        const item = new ClipboardItem({
          'text/html': new Blob([fullHtmlDoc], { type: 'text/html' }),
          'text/plain': new Blob([cleanText], { type: 'text/plain' })
        });
        await navigator.clipboard.write([item]);
        return { ok: true, mode: 'rich' };
      } catch {
        // Continuar al fallback de texto / selección DOM
      }
    }

    if (typeof navigator.clipboard.writeText === 'function' && !cleanHtml) {
      try {
        await navigator.clipboard.writeText(cleanText);
        return { ok: true, mode: 'text' };
      } catch {
        // Continuar al fallback DOM
      }
    }
  }

  if (typeof document !== 'undefined') {
    const host = document.createElement('div');
    host.contentEditable = 'true';
    host.setAttribute('aria-hidden', 'true');
    host.style.position = 'fixed';
    host.style.left = '-9999px';
    host.style.top = '0';
    host.style.opacity = '0';
    host.innerHTML = cleanHtml || escapeHtml(cleanText).replace(/\n/g, '<br>');
    document.body.appendChild(host);
    try {
      const range = document.createRange();
      range.selectNodeContents(host);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
      sel?.removeAllRanges();
      if (copied) {
        return { ok: true, mode: 'dom' };
      }
    } catch {
      // Fallback final a writeText
    } finally {
      document.body.removeChild(host);
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(cleanText);
      return { ok: true, mode: 'text' };
    } catch {
      return { ok: false, error: 'El navegador bloqueó el acceso al portapapeles.' };
    }
  }

  return { ok: false, error: 'No fue posible copiar al portapapeles en este navegador.' };
};

/**
 * Genera una tabla resumen HTML estilizada inline lista para insertar en un correo de documento.
 */
export const buildSummaryTableHtml = ({
  title = '',
  subtitle = '',
  columns = [],
  rows = [],
  footerRows = []
} = {}) => {
  const titleHtml = title
    ? `<p style="margin: 12px 0 4px 0; font-weight: 700; color: #0f172a; font-size: 14px;">${escapeHtml(title)}</p>`
    : '';
  const subtitleHtml = subtitle
    ? `<p style="margin: 0 0 8px 0; color: #475569; font-size: 12px;">${escapeHtml(subtitle)}</p>`
    : '';

  const headHtml = columns.length > 0
    ? `<thead><tr>${columns.map((col) => {
      const label = typeof col === 'string' ? col : col?.label ?? '';
      const align = typeof col === 'object' && col?.align === 'right' ? 'right' : (typeof col === 'object' && col?.align === 'center' ? 'center' : 'left');
      return `<th style="${DEFAULT_TH_STYLE.replace('text-align: left;', `text-align: ${align};`)}">${escapeHtml(label)}</th>`;
    }).join('')}</tr></thead>`
    : '';

  const bodyHtml = rows.map((row, idx) => {
    const bg = idx % 2 === 1 ? ' background-color: #f8fafc;' : '';
    const cells = row.map((cell, cIdx) => {
      const col = columns[cIdx];
      const align = typeof col === 'object' && col?.align === 'right' ? 'right' : (typeof col === 'object' && col?.align === 'center' ? 'center' : 'left');
      return `<td style="${DEFAULT_TD_STYLE} text-align: ${align};${bg}">${escapeHtml(cell)}</td>`;
    }).join('');
    return `<tr>${cells}</tr>`;
  }).join('');

  const footHtml = footerRows.length > 0
    ? `<tfoot>${footerRows.map((row) => {
      const cells = row.map((cell, cIdx) => {
        const col = columns[cIdx];
        const align = typeof col === 'object' && col?.align === 'right' ? 'right' : (typeof col === 'object' && col?.align === 'center' ? 'center' : 'left');
        return `<td style="${DEFAULT_TD_STYLE} text-align: ${align}; font-weight: 700; background-color: #e2e8f0; color: #0f172a;">${escapeHtml(cell)}</td>`;
      }).join('');
      return `<tr>${cells}</tr>`;
    }).join('')}</tfoot>`
    : '';

  return `${titleHtml}${subtitleHtml}<table style="${DEFAULT_TABLE_STYLE}">${headHtml}<tbody>${bodyHtml}</tbody>${footHtml}</table><p><br></p>`;
};

/**
 * Estima el peso en bytes de imágenes data:image/...;base64,... incrustadas en HTML.
 */
export const estimateInlineDataImagesBytes = (html) => {
  const source = String(html ?? '');
  if (!source || !source.includes('data:image/')) return 0;
  const regex = /src\s*=\s*(?:"data:image\/(?:png|jpeg|jpg|gif|webp);base64,([^"]+)"|'data:image\/(?:png|jpeg|jpg|gif|webp);base64,([^']+)')/gi;
  let total = 0;
  let match;
  while ((match = regex.exec(source)) !== null) {
    const b64 = (match[1] ?? match[2] ?? '').replace(/\s+/g, '');
    if (!b64) continue;
    const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    total += Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
  }
  return total;
};

/**
 * Valida un archivo en el cliente antes de agregarlo a la lista de adjuntos.
 */
export const validateClientFile = (
  file,
  existingFiles = [],
  {
    reservedCount = 0,
    reservedBytes = 0,
    maxFiles = MAX_EMAIL_ATTACHMENTS,
    maxTotalBytes = MAX_EMAIL_TOTAL_BYTES
  } = {}
) => {
  const effectiveMaxFiles = Math.min(Math.max(1, Number(maxFiles || MAX_EMAIL_ATTACHMENTS)), MAX_EMAIL_ATTACHMENTS);
  const effectiveMaxBytes = Math.min(Math.max(1024 * 1024, Number(maxTotalBytes || MAX_EMAIL_TOTAL_BYTES)), MAX_EMAIL_TOTAL_BYTES);
  const name = String(file?.name || '').trim();
  if (!name) {
    return { valid: false, error: 'El archivo no tiene un nombre válido.' };
  }
  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : '';
  if (BLOCKED_ATTACHMENT_EXTENSIONS.has(ext)) {
    return { valid: false, error: `Tipo de archivo no permitido por seguridad: ${name}` };
  }
  const size = Number(file?.size || 0);
  if (size <= 0) {
    return { valid: false, error: `El archivo "${name}" está vacío.` };
  }

  const currentCount = (Array.isArray(existingFiles) ? existingFiles.length : 0) + Number(reservedCount || 0);
  if (currentCount + 1 > effectiveMaxFiles) {
    return { valid: false, error: `Máximo ${effectiveMaxFiles} archivos adjuntos por correo.` };
  }

  const currentBytes = (Array.isArray(existingFiles) ? existingFiles : [])
    .reduce((acc, f) => acc + Number(f?.size || 0), 0) + Number(reservedBytes || 0);
  if (currentBytes + size > effectiveMaxBytes) {
    const limitMb = (effectiveMaxBytes / (1024 * 1024)).toFixed(0);
    return { valid: false, error: `Agregar "${name}" excedería el límite total de ${limitMb} MB.` };
  }

  return { valid: true };
};
