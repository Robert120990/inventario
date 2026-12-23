export const MAX_EMAIL_ATTACHMENTS = 10;
export const MAX_EMAIL_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

export const BLOCKED_ATTACHMENT_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.sh', '.ps1', '.js', '.mjs', '.cjs',
  '.msi', '.vbs', '.scr', '.com', '.pif', '.jar', '.hta'
]);

const DEFAULT_TABLE_STYLE = 'border-collapse: collapse; width: auto; max-width: 100%; font-size: 13px; color: #1e293b; margin: 8px 0; border: 1px solid #cbd5e1;';
const DEFAULT_TH_STYLE = 'border: 1px solid #cbd5e1; padding: 6px 9px; background-color: #f1f5f9; color: #0f172a; font-weight: 700; text-align: left; vertical-align: top;';
const DEFAULT_TD_STYLE = 'border: 1px solid #cbd5e1; padding: 6px 9px; color: #1e293b; vertical-align: top;';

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
  const content = String(innerHtml ?? '').trim();
  if (!content) return '';
  return `<div style="font-family: Arial, Helvetica, sans-serif; font-size: 14px; color: #1e293b; line-height: 1.55;">${content}</div>`;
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
  { reservedCount = 0, reservedBytes = 0 } = {}
) => {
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
  if (currentCount + 1 > MAX_EMAIL_ATTACHMENTS) {
    return { valid: false, error: `Máximo ${MAX_EMAIL_ATTACHMENTS} archivos adjuntos por correo.` };
  }

  const currentBytes = (Array.isArray(existingFiles) ? existingFiles : [])
    .reduce((acc, f) => acc + Number(f?.size || 0), 0) + Number(reservedBytes || 0);
  if (currentBytes + size > MAX_EMAIL_TOTAL_BYTES) {
    return { valid: false, error: `Agregar "${name}" excedería el límite total de 10 MB.` };
  }

  return { valid: true };
};
