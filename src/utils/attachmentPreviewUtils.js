import { unzipSync } from 'fflate';
import { getXLSX } from './exportManager.js';
import { escapeHtml } from './emailHtmlUtils.js';
import { emailApiFetch, safeReadJson } from './emailSettingsUtils.js';

export const ATTACHMENT_CHUNK_BYTES = 3584 * 1024; // 3.5 MB por fragmento HTTP
export const MAX_ZIP_ENTRIES = 200;
export const MAX_ZIP_ENTRY_BYTES = 15 * 1024 * 1024; // 15 MB por archivo descomprimido
export const MAX_ZIP_TOTAL_BYTES = 30 * 1024 * 1024; // 30 MB acumulados descomprimidos

const SAFE_DOCX_MEDIA_RE = /^word\/media\/.+\.(?:png|jpe?g|gif|webp|bmp)$/i;

const createSafeZipFilter = ({ docxOnly = false } = {}) => {
  let entryCount = 0;
  let cumulativeBytes = 0;

  return (file) => {
    const name = String(file?.name || '');
    const lower = name.toLowerCase();
    if (!name || name.endsWith('/')) return false;

    if (docxOnly) {
      const isAllowedDocxPart =
        lower === 'word/document.xml'
        || lower === 'word/_rels/document.xml.rels'
        || SAFE_DOCX_MEDIA_RE.test(lower);
      if (!isAllowedDocxPart) return false;
    }

    entryCount += 1;
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new Error(`El archivo comprimido excede el límite de seguridad de ${MAX_ZIP_ENTRIES} entradas.`);
    }

    const declaredSize = Number(file?.originalSize || file?.size || 0);
    if (declaredSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error('Un archivo dentro del contenedor supera el límite de seguridad de 15 MB descomprimidos.');
    }

    cumulativeBytes += declaredSize;
    if (cumulativeBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('El contenido descomprimido supera el límite de seguridad de 30 MB.');
    }

    return true;
  };
};

const assertDecompressedBudget = (archive) => {
  const entries = Object.values(archive || {});
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`El archivo comprimido excede el límite de seguridad de ${MAX_ZIP_ENTRIES} entradas.`);
  }
  let totalBytes = 0;
  for (const fileBytes of entries) {
    const len = fileBytes?.byteLength || 0;
    if (len > MAX_ZIP_ENTRY_BYTES) {
      throw new Error('Un archivo dentro del contenedor supera el límite de seguridad de 15 MB descomprimidos.');
    }
    totalBytes += len;
    if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('El contenido descomprimido supera el límite de seguridad de 30 MB.');
    }
  }
};

const EXT_MIME_FALLBACK = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

export const getFileExtension = (filename = '') => {
  const clean = String(filename || '').trim().toLowerCase();
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx) : '';
};

export const inferMimeType = (filename = '', contentType = '') => {
  const cleanType = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = getFileExtension(filename);
  if (cleanType && cleanType !== 'application/octet-stream' && cleanType !== 'binary/octet-stream') {
    return cleanType;
  }
  return EXT_MIME_FALLBACK[ext] || cleanType || 'application/octet-stream';
};

/**
 * Clasifica el tipo de visor integrado para un archivo adjunto.
 */
export const detectPreviewKind = (filename = '', contentType = '') => {
  const ext = getFileExtension(filename);
  const mime = inferMimeType(filename, contentType);

  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'].includes(ext) || mime.startsWith('image/')) return 'image';
  if (ext === '.docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (ext === '.doc' || mime === 'application/msword') return 'doc';
  if (
    ['.xlsx', '.xls', '.csv', '.tsv'].includes(ext) ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values'
  ) {
    return 'spreadsheet';
  }
  if (ext === '.json' || mime === 'application/json') return 'json';
  if (['.html', '.htm'].includes(ext) || mime === 'text/html') return 'html';
  if (['.txt', '.xml', '.log', '.md', '.sql', '.ini'].includes(ext) || mime.startsWith('text/') || mime === 'application/xml') {
    return 'text';
  }
  if (ext === '.zip' || mime === 'application/zip' || mime === 'application/x-zip-compressed') return 'zip';
  if (['.mp3', '.wav', '.ogg'].includes(ext) || mime.startsWith('audio/')) return 'audio';
  if (['.mp4', '.webm'].includes(ext) || mime.startsWith('video/')) return 'video';
  return 'binary';
};

/**
 * Decodifica una cadena Base64 a Uint8Array tanto en navegador como en Node.js.
 */
export const base64ToUint8Array = (b64) => {
  const clean = String(b64 || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  if (typeof globalThis.Buffer !== 'undefined') {
    const buf = globalThis.Buffer.from(clean, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
};

/**
 * Obtiene los bytes completos de un adjunto (desde Base64 inline o descargándolo por fragmentos de 3.5 MB).
 */
export const fetchEmailAttachmentBytes = async ({
  apiBaseUrl = '',
  authHeaders = {},
  folder = 'INBOX',
  uid,
  attachment,
  attachmentIndex = 0,
  onProgress,
  signal,
  fetchImpl
} = {}) => {
  if (!attachment) {
    throw new Error('Archivo adjunto no especificado.');
  }

  const resolvedMime = inferMimeType(attachment.filename, attachment.contentType);

  if (attachment.bytes instanceof Uint8Array && attachment.bytes.byteLength > 0) {
    onProgress?.(attachment.bytes.byteLength, attachment.bytes.byteLength);
    return {
      bytes: attachment.bytes,
      filename: attachment.filename || 'adjunto',
      contentType: resolvedMime
    };
  }

  if (attachment.contentBase64) {
    const bytes = base64ToUint8Array(attachment.contentBase64);
    onProgress?.(bytes.byteLength, bytes.byteLength);
    return {
      bytes,
      filename: attachment.filename || 'adjunto',
      contentType: resolvedMime
    };
  }

  if (!uid) {
    throw new Error('No se encontró el identificador del correo para descargar este archivo.');
  }

  const idx = Number.isInteger(Number(attachment.index)) ? Number(attachment.index) : Number(attachmentIndex || 0);
  const expectedSize = Math.max(0, Number(attachment.size || 0));
  const chunks = [];
  let offset = 0;
  let totalBytes = expectedSize;
  let serverFilename = attachment.filename || 'adjunto';
  let serverMime = resolvedMime;

  while (true) {
    if (signal?.aborted) {
      const abortErr = new Error('Descarga cancelada.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const url = `${apiBaseUrl}/api/email/messages/${encodeURIComponent(uid)}/attachments/${encodeURIComponent(idx)}?folder=${encodeURIComponent(folder)}&offset=${offset}&length=${ATTACHMENT_CHUNK_BYTES}`;
    const res = await emailApiFetch(url, { headers: authHeaders, ...(signal ? { signal } : {}), fetchImpl });
    if (!res.ok) {
      const errJson = await safeReadJson(res, `No se pudo descargar el adjunto (HTTP ${res.status}).`);
      throw new Error(errJson?.error || `No se pudo descargar el adjunto (HTTP ${res.status}).`);
    }

    const totalHeader = Number.parseInt(res.headers.get('x-attachment-total-bytes') || '', 10);
    if (Number.isInteger(totalHeader) && totalHeader >= 0) {
      totalBytes = totalHeader;
    }
    const nameHeader = res.headers.get('x-attachment-filename');
    if (nameHeader) {
      try { serverFilename = decodeURIComponent(nameHeader); } catch { /* noop */ }
    }
    const mimeHeader = res.headers.get('x-attachment-content-type');
    if (mimeHeader) {
      serverMime = inferMimeType(serverFilename, mimeHeader);
    }

    const buf = await res.arrayBuffer();
    const part = new Uint8Array(buf);
    chunks.push(part);
    offset += part.byteLength;
    onProgress?.(offset, totalBytes || offset);

    if (part.byteLength === 0 || part.byteLength < ATTACHMENT_CHUNK_BYTES || (totalBytes > 0 && offset >= totalBytes)) {
      break;
    }
  }

  const combined = new Uint8Array(offset);
  let cursor = 0;
  for (const part of chunks) {
    combined.set(part, cursor);
    cursor += part.byteLength;
  }

  return {
    bytes: combined,
    filename: serverFilename,
    contentType: serverMime
  };
};

/**
 * Dispara la descarga local del archivo en el navegador del usuario.
 */
export const triggerBrowserDownload = (bytesOrBlob, filename = 'archivo', contentType = 'application/octet-stream') => {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = bytesOrBlob instanceof Blob
    ? bytesOrBlob
    : new Blob([bytesOrBlob], { type: inferMimeType(filename, contentType) });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'archivo';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
};

// ============================================================================
// PARSER LIGERO XML / OPENXML (.DOCX) -> HTML CON TABLAS, ESTILOS E IMÁGENES
// ============================================================================

const decodeXmlEntities = (str = '') => String(str)
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
    const cp = Number.parseInt(hex, 16);
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  })
  .replace(/&#(\d+);/g, (_, dec) => {
    const cp = Number.parseInt(dec, 10);
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  })
  .replace(/&amp;/g, '&');

const parseXmlAttributes = (attrStr = '') => {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
};

const stripNs = (tagName = '') => {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
};

const getAttrLocal = (attrs, localName) => {
  if (!attrs) return undefined;
  if (attrs[localName] !== undefined) return attrs[localName];
  for (const key of Object.keys(attrs)) {
    if (stripNs(key) === localName) return attrs[key];
  }
  return undefined;
};

export const parseXmlToAst = (xml = '') => {
  const root = { tag: 'root', local: 'root', attrs: {}, children: [] };
  const stack = [root];
  const tokenRe = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([a-zA-Z0-9_:-]+)\s*>|<([a-zA-Z0-9_:-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let match;

  while ((match = tokenRe.exec(xml)) !== null) {
    const [, cdataText, closeTag, openTag, rawAttrs, selfClose, rawText] = match;
    const parent = stack[stack.length - 1];

    if (cdataText !== undefined) {
      parent.children.push({ type: 'text', text: cdataText });
    } else if (closeTag !== undefined) {
      const closeLocal = stripNs(closeTag);
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === closeTag || stack[i].local === closeLocal) {
          stack.length = i;
          break;
        }
      }
    } else if (openTag !== undefined) {
      const node = {
        type: 'el',
        tag: openTag,
        local: stripNs(openTag),
        attrs: parseXmlAttributes(rawAttrs),
        children: []
      };
      parent.children.push(node);
      if (!selfClose) {
        stack.push(node);
      }
    } else if (rawText !== undefined) {
      parent.children.push({ type: 'text', text: decodeXmlEntities(rawText) });
    }
  }
  return root;
};

const findChild = (node, localName) => (
  node?.children?.find((c) => c.type === 'el' && c.local === localName) || null
);

const findChildren = (node, localName) => (
  (node?.children || []).filter((c) => c.type === 'el' && c.local === localName)
);

const findDescendants = (node, localName, out = []) => {
  for (const child of (node?.children || [])) {
    if (child.type === 'el') {
      if (child.local === localName) out.push(child);
      findDescendants(child, localName, out);
    }
  }
  return out;
};

const DOCX_HIGHLIGHT_MAP = {
  yellow: '#ffff00',
  green: '#86efac',
  cyan: '#67e8f9',
  magenta: '#f0abfc',
  blue: '#93c5fd',
  red: '#fca5a5',
  darkBlue: '#1e3a8a',
  darkCyan: '#155e75',
  darkGreen: '#166534',
  darkMagenta: '#86198f',
  darkRed: '#991b1b',
  darkYellow: '#ca8a04',
  darkGray: '#94a3b8',
  lightGray: '#e2e8f0',
  black: '#0f172a'
};

const normalizeHexColor = (val) => {
  const clean = String(val || '').trim().replace(/^#/, '');
  if (!clean || clean.toLowerCase() === 'auto' || clean.toLowerCase() === 'none') return null;
  if (/^[0-9a-fA-F]{6}$/.test(clean) || /^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean}`;
  }
  return null;
};

const uint8ToBase64 = (bytes) => {
  if (typeof globalThis.Buffer !== 'undefined') {
    return globalThis.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

/**
 * Convierte un archivo .docx (bytes ZIP OpenXML) a HTML fiel con párrafos, formatos, colores,
 * tablas combinadas e imágenes embebidas de word/media/*.
 */
export const parseDocxBytesToHtml = (bytes, { useBlobUrls = true } = {}) => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const archive = unzipSync(u8, { filter: createSafeZipFilter({ docxOnly: true }) });
  assertDecompressedBudget(archive);
  const decoder = new TextDecoder('utf-8');
  const createdUrls = [];

  const readArchiveText = (pathKey) => {
    const exact = archive[pathKey] || archive[Object.keys(archive).find((k) => k.toLowerCase() === pathKey.toLowerCase())];
    return exact ? decoder.decode(exact) : '';
  };

  const docXml = readArchiveText('word/document.xml');
  if (!docXml) {
    throw new Error('El archivo .docx no contiene word/document.xml válido.');
  }

  // Resolver relaciones (imágenes en word/media/* e hipervínculos)
  const relsMap = new Map();
  const relsXml = readArchiveText('word/_rels/document.xml.rels');
  if (relsXml) {
    const relsAst = parseXmlToAst(relsXml);
    for (const rel of findDescendants(relsAst, 'Relationship')) {
      const id = getAttrLocal(rel.attrs, 'Id');
      const target = getAttrLocal(rel.attrs, 'Target') || '';
      const targetMode = getAttrLocal(rel.attrs, 'TargetMode') || '';
      if (!id || !target) continue;

      if (targetMode.toLowerCase() === 'external' || /^https?:\/\/|^mailto:/i.test(target)) {
        relsMap.set(id, { kind: 'link', href: target });
        continue;
      }

      const normalizedPath = target.startsWith('/')
        ? target.slice(1)
        : (target.startsWith('word/') ? target : `word/${target.replace(/^\.\.\//, '')}`);
      const fileEntryKey = Object.keys(archive).find((k) => k.toLowerCase() === normalizedPath.toLowerCase());
      if (fileEntryKey && archive[fileEntryKey] && SAFE_DOCX_MEDIA_RE.test(fileEntryKey)) {
        const imgBytes = archive[fileEntryKey];
        const mime = inferMimeType(fileEntryKey, 'image/png');
        if (mime.startsWith('image/') && mime !== 'image/svg+xml') {
          if (useBlobUrls && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            const url = URL.createObjectURL(new Blob([imgBytes], { type: mime }));
            createdUrls.push(url);
            relsMap.set(id, { kind: 'image', src: url });
          } else {
            relsMap.set(id, { kind: 'image', src: `data:${mime};base64,${uint8ToBase64(imgBytes)}` });
          }
        }
      }
    }
  }

  const renderRun = (runNode) => {
    const rPr = findChild(runNode, 'rPr');
    const styles = [];
    if (rPr) {
      const bNode = findChild(rPr, 'b');
      if (bNode && getAttrLocal(bNode.attrs, 'val') !== '0' && getAttrLocal(bNode.attrs, 'val') !== 'false') {
        styles.push('font-weight: 700');
      }
      const iNode = findChild(rPr, 'i');
      if (iNode && getAttrLocal(iNode.attrs, 'val') !== '0' && getAttrLocal(iNode.attrs, 'val') !== 'false') {
        styles.push('font-style: italic');
      }
      const uNode = findChild(rPr, 'u');
      if (uNode && getAttrLocal(uNode.attrs, 'val') !== 'none') {
        styles.push('text-decoration: underline');
      }
      const sNode = findChild(rPr, 'strike');
      if (sNode && getAttrLocal(sNode.attrs, 'val') !== '0' && getAttrLocal(sNode.attrs, 'val') !== 'false') {
        styles.push('text-decoration: line-through');
      }
      const szNode = findChild(rPr, 'sz');
      if (szNode) {
        const halfPts = Number.parseFloat(getAttrLocal(szNode.attrs, 'val') || '');
        if (Number.isFinite(halfPts) && halfPts > 0) {
          styles.push(`font-size: ${Math.max(8, Math.min(48, halfPts / 2))}pt`);
        }
      }
      const colorNode = findChild(rPr, 'color');
      if (colorNode) {
        const hex = normalizeHexColor(getAttrLocal(colorNode.attrs, 'val'));
        if (hex) styles.push(`color: ${hex}`);
      }
      const hlNode = findChild(rPr, 'highlight');
      if (hlNode) {
        const hlVal = getAttrLocal(hlNode.attrs, 'val');
        const hlHex = DOCX_HIGHLIGHT_MAP[hlVal] || normalizeHexColor(hlVal);
        if (hlHex) styles.push(`background-color: ${hlHex}`);
      } else {
        const shdNode = findChild(rPr, 'shd');
        if (shdNode) {
          const fillHex = normalizeHexColor(getAttrLocal(shdNode.attrs, 'fill'));
          if (fillHex) styles.push(`background-color: ${fillHex}`);
        }
      }
    }

    let inner = '';
    for (const child of (runNode.children || [])) {
      if (child.type !== 'el') continue;
      if (child.local === 't') {
        const txt = (child.children || []).map((t) => t.text || '').join('');
        inner += escapeHtml(txt);
      } else if (child.local === 'tab') {
        inner += '&emsp;';
      } else if (child.local === 'br' || child.local === 'cr') {
        inner += '<br>';
      } else if (child.local === 'drawing' || child.local === 'pict') {
        const blips = [...findDescendants(child, 'blip'), ...findDescendants(child, 'imagedata')];
        for (const blip of blips) {
          const rid = getAttrLocal(blip.attrs, 'embed') || getAttrLocal(blip.attrs, 'id');
          const resolved = rid ? relsMap.get(rid) : null;
          if (resolved?.kind === 'image') {
            inner += `<img src="${escapeHtml(resolved.src)}" alt="Imagen documento" style="max-width: 100%; height: auto; margin: 6px 0; border-radius: 4px;" />`;
          }
        }
      }
    }

    if (!inner) return '';
    return styles.length > 0 ? `<span style="${styles.join('; ')};">${inner}</span>` : inner;
  };

  const renderParagraph = (pNode) => {
    const pPr = findChild(pNode, 'pPr');
    let tag = 'p';
    const pStyles = ['margin: 0 0 8px 0', 'line-height: 1.45'];
    let isListItem = false;

    if (pPr) {
      const pStyleNode = findChild(pPr, 'pStyle');
      const styleVal = String(getAttrLocal(pStyleNode?.attrs, 'val') || '').toLowerCase();
      if (/^(heading1|titulo1|ttulo1)$/.test(styleVal)) {
        tag = 'h1';
        pStyles.push('font-size: 18pt; font-weight: 700; margin: 14px 0 8px 0');
      } else if (/^(heading2|titulo2|ttulo2)$/.test(styleVal)) {
        tag = 'h2';
        pStyles.push('font-size: 15pt; font-weight: 700; margin: 12px 0 6px 0');
      } else if (/^(heading3|titulo3|ttulo3)$/.test(styleVal)) {
        tag = 'h3';
        pStyles.push('font-size: 13pt; font-weight: 700; margin: 10px 0 6px 0');
      }

      const jcNode = findChild(pPr, 'jc');
      const jcVal = String(getAttrLocal(jcNode?.attrs, 'val') || '').toLowerCase();
      if (jcVal === 'center') pStyles.push('text-align: center');
      else if (jcVal === 'right' || jcVal === 'end') pStyles.push('text-align: right');
      else if (jcVal === 'both' || jcVal === 'distribute') pStyles.push('text-align: justify');

      const shdNode = findChild(pPr, 'shd');
      if (shdNode) {
        const fillHex = normalizeHexColor(getAttrLocal(shdNode.attrs, 'fill'));
        if (fillHex) pStyles.push(`background-color: ${fillHex}; padding: 2px 4px`);
      }

      if (findChild(pPr, 'numPr')) {
        isListItem = true;
        pStyles.push('padding-left: 18px');
      }
    }

    let content = '';
    for (const child of (pNode.children || [])) {
      if (child.type !== 'el') continue;
      if (child.local === 'r') {
        content += renderRun(child);
      } else if (child.local === 'hyperlink') {
        const rid = getAttrLocal(child.attrs, 'id');
        const linkRel = rid ? relsMap.get(rid) : null;
        const linkInner = findChildren(child, 'r').map(renderRun).join('');
        if (linkRel?.kind === 'link' && /^https?:\/\/|^mailto:/i.test(linkRel.href)) {
          content += `<a href="${escapeHtml(linkRel.href)}" target="_blank" rel="noopener noreferrer" style="color: #0067c0; text-decoration: underline;">${linkInner}</a>`;
        } else {
          content += linkInner;
        }
      }
    }

    if (isListItem && content) {
      content = `• ${content}`;
    }

    return `<${tag} style="${pStyles.join('; ')};">${content || '<br>'}</${tag}>`;
  };

  const renderTable = (tblNode) => {
    const rowsHtml = [];
    for (const tr of findChildren(tblNode, 'tr')) {
      const cellsHtml = [];
      for (const tc of findChildren(tr, 'tc')) {
        const tcPr = findChild(tc, 'tcPr');
        let colspanAttr = '';
        const cellStyles = [
          'border: 1px solid #cbd5e1',
          'padding: 6px 8px',
          'vertical-align: top'
        ];
        if (tcPr) {
          const gridSpan = findChild(tcPr, 'gridSpan');
          const spanNum = Number.parseInt(getAttrLocal(gridSpan?.attrs, 'val') || '1', 10);
          if (Number.isInteger(spanNum) && spanNum > 1) {
            colspanAttr = ` colspan="${Math.min(spanNum, 40)}"`;
          }
          const shd = findChild(tcPr, 'shd');
          const fillHex = normalizeHexColor(getAttrLocal(shd?.attrs, 'fill'));
          if (fillHex) {
            cellStyles.push(`background-color: ${fillHex}`);
          }
        }
        const innerBlocks = renderBlockChildren(tc);
        cellsHtml.push(`<td${colspanAttr} style="${cellStyles.join('; ')};">${innerBlocks || '&nbsp;'}</td>`);
      }
      rowsHtml.push(`<tr>${cellsHtml.join('')}</tr>`);
    }
    return `<div style="overflow-x: auto; margin: 10px 0;"><table style="border-collapse: collapse; width: 100%; font-size: 10.5pt;">${rowsHtml.join('')}</table></div>`;
  };

  function renderBlockChildren(containerNode) {
    let out = '';
    for (const child of (containerNode?.children || [])) {
      if (child.type !== 'el') continue;
      if (child.local === 'p') {
        out += renderParagraph(child);
      } else if (child.local === 'tbl') {
        out += renderTable(child);
      } else if (child.local === 'sdt') {
        const sdtContent = findChild(child, 'sdtContent');
        if (sdtContent) out += renderBlockChildren(sdtContent);
      }
    }
    return out;
  }

  const ast = parseXmlToAst(docXml);
  const bodyNode = findDescendants(ast, 'body')[0] || ast;
  const bodyHtml = renderBlockChildren(bodyNode);

  return {
    html: bodyHtml || '<p style="color:#64748b;">(Documento Word sin texto visible)</p>',
    cleanupUrls: createdUrls
  };
};

/**
 * Intenta renderizar archivos .doc (HTML/Word generados por ERP/Inventario o texto extraíble).
 */
export const parseLegacyDocBytes = (bytes) => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Firma binaria OLE2 Compound Document: D0 CF 11 E0
  const isOleBinary = u8.length >= 4 && u8[0] === 0xd0 && u8[1] === 0xcf && u8[2] === 0x11 && u8[3] === 0xe0;
  if (!isOleBinary) {
    const txt = new TextDecoder('utf-8', { fatal: false }).decode(u8);
    if (/<html\b|<body\b|<table\b|<p\b/i.test(txt)) {
      return { mode: 'html', html: txt };
    }
    return { mode: 'text', text: txt };
  }
  return {
    mode: 'ole_binary',
    message: 'Este archivo es un documento Word binario clásico (.doc Word 97-2003). Puedes descargarlo para abrirlo en Microsoft Word o LibreOffice.'
  };
};

/**
 * Parsea un archivo Excel (.xlsx, .xls, .csv, .tsv) a hojas y filas tabulares para previsualización en navegador.
 */
export const parseSpreadsheetPreview = async (bytes, { maxPreviewRows = 400 } = {}) => {
  const XLSX = await getXLSX();
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const workbook = XLSX.read(u8, { type: 'array', cellDates: true, sheetRows: maxPreviewRows + 50 });
  const sheetNames = workbook.SheetNames || [];

  const sheets = sheetNames.map((name) => {
    const ws = workbook.Sheets[name];
    const allRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
    // Recortar filas finales completamente vacías
    let lastNonEmpty = allRows.length - 1;
    while (lastNonEmpty >= 0 && (!Array.isArray(allRows[lastNonEmpty]) || allRows[lastNonEmpty].every((c) => String(c ?? '').trim() === ''))) {
      lastNonEmpty -= 1;
    }
    const trimmedRows = allRows.slice(0, lastNonEmpty + 1);
    const maxCols = trimmedRows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    const previewRows = trimmedRows.slice(0, maxPreviewRows).map((r) => (
      Array.from({ length: maxCols }, (_, idx) => String(r?.[idx] ?? ''))
    ));

    return {
      name,
      rows: previewRows,
      totalRows: trimmedRows.length,
      totalCols: maxCols,
      truncated: trimmedRows.length > maxPreviewRows
    };
  });

  return { sheets };
};

/**
 * Lista el contenido interno de un archivo .zip permitiendo descargar o inspeccionar sus entradas.
 */
export const parseZipDirectoryPreview = (bytes) => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const archive = unzipSync(u8, { filter: createSafeZipFilter({ docxOnly: false }) });
  assertDecompressedBudget(archive);
  const entries = Object.entries(archive)
    .filter(([path]) => !path.endsWith('/'))
    .map(([path, fileBytes]) => ({
      path,
      filename: path.split('/').pop() || path,
      size: fileBytes.byteLength,
      bytes: fileBytes,
      previewKind: detectPreviewKind(path, '')
    }));
  return { entries };
};
