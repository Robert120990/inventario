import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import DOMPurify from 'dompurify';
import {
  X, Download, ExternalLink, RefreshCw, ZoomIn, ZoomOut, RotateCw,
  FileText, FileSpreadsheet, Image as ImageIcon, Archive, File,
  ChevronLeft, ChevronRight, Search, ClipboardCopy, Eye, ArrowLeft
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import {
  detectPreviewKind,
  inferMimeType,
  fetchEmailAttachmentBytes,
  triggerBrowserDownload,
  parseDocxBytesToHtml,
  parseLegacyDocBytes,
  parseSpreadsheetPreview,
  parseZipDirectoryPreview
} from '../../utils/attachmentPreviewUtils';
import { copyRichTableToClipboard, escapeHtml } from '../../utils/emailHtmlUtils';
import { storeBoundedBytesCache } from '../../utils/emailSettingsUtils';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const getAuthHeaders = () => {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('inv_token') : null;
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const formatBytes = (bytes) => {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};

const KIND_LABELS = {
  pdf: 'Documento PDF',
  image: 'Imagen',
  docx: 'Microsoft Word (.docx)',
  doc: 'Documento Word (.doc)',
  spreadsheet: 'Hoja de Cálculo Excel / CSV',
  json: 'Datos JSON / DTE',
  html: 'Documento HTML',
  text: 'Texto Plano',
  zip: 'Archivo Comprimido (.zip)',
  audio: 'Audio',
  video: 'Video',
  binary: 'Archivo Adjunto'
};

const renderKindIcon = (kind) => {
  if (kind === 'image') return <ImageIcon size={18} style={{ color: '#8b5cf6' }} />;
  if (kind === 'spreadsheet') return <FileSpreadsheet size={18} style={{ color: '#10b981' }} />;
  if (kind === 'zip') return <Archive size={18} style={{ color: '#f59e0b' }} />;
  if (kind === 'pdf' || kind === 'docx' || kind === 'doc' || kind === 'text' || kind === 'json') {
    return <FileText size={18} style={{ color: 'var(--color-primary)' }} />;
  }
  return <File size={18} style={{ color: 'var(--color-text-light)' }} />;
};

const SAFE_TAB_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp'
]);

const PREVIEW_TAB_CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\';">';

const sanitizePreviewHtml = (rawHtml) => DOMPurify.sanitize(String(rawHtml || ''), {
  ALLOWED_TAGS: [
    'div', 'p', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'blockquote', 'pre', 'code',
    'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col', 'caption',
    'a', 'img'
  ],
  ALLOWED_ATTR: [
    'style', 'colspan', 'rowspan', 'align', 'valign', 'width', 'height',
    'border', 'cellpadding', 'cellspacing', 'href', 'target', 'rel', 'src', 'alt'
  ],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:blob:|data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,|https?:|mailto:)/i
});

const EmailAttachmentPreviewModal = ({
  isOpen,
  onClose,
  attachment = null,
  attachmentIndex = 0,
  allAttachments = [],
  onSelectAttachment = null,
  messageUid = null,
  folder = 'INBOX',
  cachedBytesMap = null
}) => {
  // Permite abrir un archivo interno de un .zip sin perder el adjunto raíz
  const [nestedAttachment, setNestedAttachment] = useState(null);
  const activeAttachment = nestedAttachment || attachment;

  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ loaded: 0, total: 0 });
  const [error, setError] = useState('');

  const [loadedBytes, setLoadedBytes] = useState(null);
  const [blobUrl, setBlobUrl] = useState('');
  const [docxHtml, setDocxHtml] = useState('');
  const [legacyDocResult, setLegacyDocResult] = useState(null);
  const [spreadsheetData, setSpreadsheetData] = useState(null);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [sheetSearch, setSheetSearch] = useState('');
  const [textContent, setTextContent] = useState('');
  const [zipEntries, setZipEntries] = useState([]);

  const [zoom, setZoom] = useState(100);
  const [rotation, setRotation] = useState(0);

  useEffect(() => {
    setNestedAttachment(null);
  }, [attachment, isOpen]);

  const previewKind = useMemo(
    () => detectPreviewKind(activeAttachment?.filename, activeAttachment?.contentType),
    [activeAttachment?.filename, activeAttachment?.contentType]
  );

  const cacheKey = useMemo(() => {
    if (!activeAttachment || nestedAttachment) return null;
    const idx = Number.isInteger(Number(activeAttachment.index)) ? Number(activeAttachment.index) : attachmentIndex;
    return `${folder}::${messageUid || 'local'}::${idx}::${activeAttachment.filename || ''}`;
  }, [activeAttachment, nestedAttachment, folder, messageUid, attachmentIndex]);

  useEffect(() => {
    if (!isOpen || !activeAttachment) return undefined;

    let cancelled = false;
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let localObjectUrl = '';
    let extraCleanupUrls = [];

    const loadAndParse = async () => {
      setLoading(true);
      setError('');
      setLoadedBytes(null);
      setBlobUrl('');
      setDocxHtml('');
      setLegacyDocResult(null);
      setSpreadsheetData(null);
      setActiveSheetIdx(0);
      setSheetSearch('');
      setTextContent('');
      setZipEntries([]);
      setZoom(100);
      setRotation(0);
      setProgress({ loaded: 0, total: Number(activeAttachment.size || 0) });

      try {
        let bytes = null;
        let resolvedMime = inferMimeType(activeAttachment.filename, activeAttachment.contentType);

        if (cacheKey && cachedBytesMap?.current?.has(cacheKey)) {
          bytes = cachedBytesMap.current.get(cacheKey);
        } else {
          const fetched = await fetchEmailAttachmentBytes({
            apiBaseUrl: API_BASE_URL,
            authHeaders: getAuthHeaders(),
            folder,
            uid: messageUid,
            attachment: activeAttachment,
            attachmentIndex,
            signal: abortController?.signal,
            onProgress: (loaded, total) => {
              if (!cancelled) setProgress({ loaded, total });
            }
          });
          bytes = fetched.bytes;
          resolvedMime = inferMimeType(fetched.filename, fetched.contentType);
          if (cacheKey && cachedBytesMap?.current && bytes?.byteLength) {
            storeBoundedBytesCache(cachedBytesMap.current, cacheKey, bytes);
          }
        }

        if (cancelled) return;
        setLoadedBytes(bytes);

        // Solo reservar Blob/ObjectURL para tipos que realmente renderizan desde blobUrl
        if (previewKind === 'pdf' || previewKind === 'image' || previewKind === 'audio' || previewKind === 'video') {
          const safeBlobMime = previewKind === 'pdf'
            ? 'application/pdf'
            : resolvedMime;
          const blob = new Blob([bytes], { type: safeBlobMime });
          localObjectUrl = URL.createObjectURL(blob);
          setBlobUrl(localObjectUrl);
        }

        if (previewKind === 'docx') {
          const parsedDocx = parseDocxBytesToHtml(bytes, { useBlobUrls: true });
          extraCleanupUrls = parsedDocx.cleanupUrls || [];
          if (!cancelled) {
            setDocxHtml(sanitizePreviewHtml(parsedDocx.html));
          }
        } else if (previewKind === 'doc') {
          const docRes = parseLegacyDocBytes(bytes);
          if (!cancelled) {
            if (docRes.mode === 'html') {
              setLegacyDocResult({ mode: 'html', html: sanitizePreviewHtml(docRes.html) });
            } else {
              setLegacyDocResult(docRes);
            }
          }
        } else if (previewKind === 'spreadsheet') {
          const parsedSheet = await parseSpreadsheetPreview(bytes);
          if (!cancelled) {
            setSpreadsheetData(parsedSheet);
          }
        } else if (previewKind === 'json') {
          const rawTxt = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          try {
            const pretty = JSON.stringify(JSON.parse(rawTxt), null, 2);
            if (!cancelled) setTextContent(pretty);
          } catch {
            if (!cancelled) setTextContent(rawTxt);
          }
        } else if (previewKind === 'text' || previewKind === 'html') {
          const rawTxt = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          if (!cancelled) setTextContent(rawTxt);
        } else if (previewKind === 'zip') {
          const zipRes = parseZipDirectoryPreview(bytes);
          if (!cancelled) setZipEntries(zipRes.entries || []);
        }
      } catch (err) {
        if (!cancelled && err?.name !== 'AbortError') {
          setError(err?.message || 'No se pudo cargar la vista previa del archivo.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    loadAndParse();

    return () => {
      cancelled = true;
      abortController?.abort();
      if (localObjectUrl) URL.revokeObjectURL(localObjectUrl);
      extraCleanupUrls.forEach((u) => {
        try { URL.revokeObjectURL(u); } catch { /* noop */ }
      });
    };
  }, [isOpen, activeAttachment, attachmentIndex, folder, messageUid, previewKind, cacheKey, cachedBytesMap]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation?.();
        if (nestedAttachment) setNestedAttachment(null);
        else onClose?.();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, nestedAttachment, onClose]);

  const handleDownloadCurrent = useCallback(() => {
    if (!loadedBytes || !activeAttachment) return;
    triggerBrowserDownload(
      loadedBytes,
      activeAttachment.filename || 'adjunto',
      activeAttachment.contentType
    );
    toast.success(`Descargando "${activeAttachment.filename || 'adjunto'}"`);
  }, [loadedBytes, activeAttachment]);

  const resolvedAttachmentMime = useMemo(
    () => inferMimeType(activeAttachment?.filename, activeAttachment?.contentType),
    [activeAttachment?.filename, activeAttachment?.contentType]
  );

  const isSafeRasterImageForTab = useMemo(() => (
    previewKind === 'image'
    && !/\.svg$/i.test(String(activeAttachment?.filename || ''))
    && SAFE_TAB_RASTER_IMAGE_MIMES.has(resolvedAttachmentMime)
  ), [previewKind, activeAttachment?.filename, resolvedAttachmentMime]);

  const handleOpenInNewTab = useCallback(() => {
    if (!loadedBytes || !activeAttachment) return;
    const safeTitle = escapeHtml(activeAttachment.filename || 'Vista previa');

    if (previewKind === 'pdf' || isSafeRasterImageForTab || previewKind === 'text' || previewKind === 'json') {
      const targetMime = previewKind === 'json' || previewKind === 'text'
        ? 'text/plain;charset=utf-8'
        : (previewKind === 'pdf' ? 'application/pdf' : resolvedAttachmentMime);
      const tabBlob = new Blob([loadedBytes], { type: targetMime });
      const tabUrl = URL.createObjectURL(tabBlob);
      window.open(tabUrl, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(tabUrl), 60000);
      return;
    }

    if (previewKind === 'docx' || (previewKind === 'doc' && legacyDocResult?.mode === 'html')) {
      let standaloneBody = '';
      if (previewKind === 'docx') {
        // Usar data:image/... para que la pestaña independiente conserve todas las imágenes sin depender del ciclo de vida del modal
        const standaloneParsed = parseDocxBytesToHtml(loadedBytes, { useBlobUrls: false });
        standaloneBody = sanitizePreviewHtml(standaloneParsed.html);
      } else {
        standaloneBody = legacyDocResult.html;
      }
      const docHtmlPage = `<!doctype html><html lang="es"><head><meta charset="utf-8">${PREVIEW_TAB_CSP_META}<title>${safeTitle}</title><style>body{background:#e2e8f0;margin:0;padding:24px;font-family:Calibri,Arial,sans-serif;color:#0f172a;}.page{max-width:860px;margin:0 auto;background:#fff;padding:36px 44px;border-radius:8px;box-shadow:0 4px 20px rgba(0,0,0,0.12);}table{border-collapse:collapse;width:100%;}img{max-width:100%;height:auto;}</style></head><body><div class="page">${standaloneBody}</div></body></html>`;
      const tabUrl = URL.createObjectURL(new Blob([docHtmlPage], { type: 'text/html;charset=utf-8' }));
      window.open(tabUrl, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(tabUrl), 60000);
      return;
    }

    if (previewKind === 'spreadsheet' && spreadsheetData?.sheets?.length > 0) {
      const sheet = spreadsheetData.sheets[activeSheetIdx] || spreadsheetData.sheets[0];
      const rowsHtml = sheet.rows.map((r, rIdx) => (
        `<tr>${r.map((cell) => (
          rIdx === 0
            ? `<th style="border:1px solid #cbd5e1;padding:6px 9px;background:#f1f5f9;text-align:left;">${escapeHtml(cell)}</th>`
            : `<td style="border:1px solid #cbd5e1;padding:5px 9px;">${escapeHtml(cell)}</td>`
        )).join('')}</tr>`
      )).join('');
      const sheetPage = `<!doctype html><html lang="es"><head><meta charset="utf-8">${PREVIEW_TAB_CSP_META}<title>${safeTitle} — ${escapeHtml(sheet.name)}</title><style>body{font-family:Arial,sans-serif;margin:16px;color:#0f172a;}table{border-collapse:collapse;font-size:12.5px;}</style></head><body><h3 style="margin-top:0;">${safeTitle} (${escapeHtml(sheet.name)})</h3><table>${rowsHtml}</table></body></html>`;
      const tabUrl = URL.createObjectURL(new Blob([sheetPage], { type: 'text/html;charset=utf-8' }));
      window.open(tabUrl, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(tabUrl), 60000);
    }
  }, [loadedBytes, activeAttachment, previewKind, isSafeRasterImageForTab, resolvedAttachmentMime, legacyDocResult, spreadsheetData, activeSheetIdx]);

  const activeSheet = spreadsheetData?.sheets?.[activeSheetIdx] || null;
  const filteredSheetRows = useMemo(() => {
    if (!activeSheet) return [];
    const q = sheetSearch.trim().toLowerCase();
    if (!q || activeSheet.rows.length <= 1) return activeSheet.rows;
    const [header, ...body] = activeSheet.rows;
    const matched = body.filter((row) => row.some((cell) => String(cell || '').toLowerCase().includes(q)));
    return [header, ...matched];
  }, [activeSheet, sheetSearch]);

  if (!isOpen || !activeAttachment) return null;

  const canOpenInTab = Boolean(
    loadedBytes && (
      previewKind === 'pdf' ||
      isSafeRasterImageForTab ||
      previewKind === 'docx' ||
      (previewKind === 'doc' && legacyDocResult?.mode === 'html') ||
      previewKind === 'spreadsheet' ||
      previewKind === 'json' ||
      previewKind === 'text'
    )
  );

  const pct = progress.total > 0
    ? Math.min(100, Math.round((progress.loaded / progress.total) * 100))
    : 0;

  return createPortal(
    <div
      className="modal-overlay"
      data-email-preview-modal="true"
      onClick={() => onClose?.()}
      style={{ zIndex: 1450 }}
    >
      <div
        className="modal-content modal-shell-flex"
        role="dialog"
        aria-modal="true"
        aria-label={`Vista previa de ${activeAttachment.filename || 'archivo'}`}
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '1120px',
          width: '96%',
          height: '90vh',
          maxHeight: '92vh',
          padding: 0,
          backgroundColor: 'var(--color-card)',
          borderRadius: 'var(--radius-xl)',
          border: '1px solid var(--color-border)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden'
        }}
      >
        {/* Encabezado del visor */}
        <div
          className="modal-shell-header"
          style={{
            padding: '0.75rem 1.15rem',
            borderBottom: '1px solid var(--color-border)',
            backgroundColor: 'var(--color-surface)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem',
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', minWidth: 0, flex: '1 1 240px' }}>
            {nestedAttachment && (
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setNestedAttachment(null)}
                style={{ padding: '0.3rem 0.55rem', fontSize: '0.75rem' }}
              >
                <ArrowLeft size={14} /> Volver al ZIP
              </button>
            )}
            {renderKindIcon(previewKind)}
            <div style={{ minWidth: 0 }}>
              <div
                title={activeAttachment.filename}
                style={{ fontWeight: 700, fontSize: '0.92rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {activeAttachment.filename || 'Archivo adjunto'}
              </div>
              <div style={{ fontSize: '0.73rem', color: 'var(--color-text-light)', display: 'flex', gap: '0.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <span>{KIND_LABELS[previewKind] || 'Archivo'}</span>
                <span>·</span>
                <span>{formatBytes(loadedBytes?.byteLength ?? activeAttachment.size)}</span>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
            {/* Navegación entre múltiples adjuntos del mismo correo */}
            {!nestedAttachment && allAttachments.length > 1 && typeof onSelectAttachment === 'function' && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', marginRight: '0.25rem' }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={attachmentIndex <= 0}
                  onClick={() => onSelectAttachment(attachmentIndex - 1)}
                  title="Adjunto anterior"
                  style={{ padding: '0.32rem 0.45rem', minHeight: '32px' }}
                >
                  <ChevronLeft size={15} />
                </button>
                <span style={{ fontSize: '0.74rem', color: 'var(--color-text-light)', padding: '0 0.25rem', whiteSpace: 'nowrap' }}>
                  {attachmentIndex + 1} / {allAttachments.length}
                </span>
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={attachmentIndex >= allAttachments.length - 1}
                  onClick={() => onSelectAttachment(attachmentIndex + 1)}
                  title="Siguiente adjunto"
                  style={{ padding: '0.32rem 0.45rem', minHeight: '32px' }}
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            )}

            {/* Controles de zoom para imágenes y documentos Word */}
            {loadedBytes && (previewKind === 'image' || previewKind === 'docx' || (previewKind === 'doc' && legacyDocResult?.mode === 'html')) && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setZoom((z) => Math.max(40, z - 20))}
                  title="Reducir zoom"
                  style={{ padding: '0.32rem 0.45rem', minHeight: '32px' }}
                >
                  <ZoomOut size={14} />
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setZoom(100)}
                  title="Restablecer zoom 100%"
                  style={{ padding: '0.32rem 0.5rem', fontSize: '0.74rem', minHeight: '32px' }}
                >
                  {zoom}%
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setZoom((z) => Math.min(240, z + 20))}
                  title="Aumentar zoom"
                  style={{ padding: '0.32rem 0.45rem', minHeight: '32px' }}
                >
                  <ZoomIn size={14} />
                </button>
                {previewKind === 'image' && (
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => setRotation((r) => (r + 90) % 360)}
                    title="Rotar 90°"
                    style={{ padding: '0.32rem 0.45rem', minHeight: '32px' }}
                  >
                    <RotateCw size={14} />
                  </button>
                )}
              </div>
            )}

            {canOpenInTab && (
              <button
                type="button"
                className="btn btn-outline"
                onClick={handleOpenInNewTab}
                title="Abrir vista del archivo en una nueva pestaña del navegador"
                style={{ fontSize: '0.78rem', padding: '0.36rem 0.7rem', minHeight: '32px' }}
              >
                <ExternalLink size={14} /> Abrir en pestaña
              </button>
            )}

            <button
              type="button"
              className="btn btn-primary"
              disabled={!loadedBytes || loading}
              onClick={handleDownloadCurrent}
              style={{ fontSize: '0.78rem', padding: '0.36rem 0.8rem', minHeight: '32px' }}
            >
              <Download size={14} /> Descargar
            </button>

            <button
              type="button"
              className="btn btn-outline"
              onClick={onClose}
              aria-label="Cerrar visor"
              style={{ padding: '0.36rem', minWidth: '34px', minHeight: '32px' }}
            >
              <X size={17} />
            </button>
          </div>
        </div>

        {/* Cuerpo principal del visor */}
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', backgroundColor: 'var(--color-bg)', overflow: 'hidden' }}>
          {loading ? (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '0.85rem', padding: '2rem' }}>
              <RefreshCw size={28} className="spin" style={{ color: 'var(--color-primary)' }} />
              <div style={{ fontWeight: 600, fontSize: '0.92rem' }}>
                Cargando vista previa de {activeAttachment.filename}...
              </div>
              {progress.total > 0 && (
                <div style={{ width: 'min(360px, 90%)', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                  <div style={{ height: '7px', borderRadius: '999px', backgroundColor: 'var(--color-border)', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${pct}%`,
                        height: '100%',
                        backgroundColor: 'var(--color-primary)',
                        transition: 'width 0.18s ease'
                      }}
                    />
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', textAlign: 'center' }}>
                    {formatBytes(progress.loaded)} de {formatBytes(progress.total)} ({pct}%)
                  </div>
                </div>
              )}
            </div>
          ) : error ? (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '0.75rem', padding: '2rem', textAlign: 'center' }}>
              <div style={{ color: 'var(--color-danger)', fontWeight: 700, fontSize: '0.95rem' }}>
                No se pudo mostrar el archivo
              </div>
              <div style={{ color: 'var(--color-text-light)', fontSize: '0.84rem', maxWidth: '480px' }}>
                {error}
              </div>
            </div>
          ) : previewKind === 'pdf' && blobUrl ? (
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              <div className="email-pdf-mobile-hint">
                <span>Si tu navegador móvil no muestra el PDF integrado, ábrelo en pestaña o descárgalo:</span>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={handleOpenInNewTab}
                    style={{ fontSize: '0.75rem', padding: '0.28rem 0.6rem', minHeight: '32px' }}
                  >
                    <ExternalLink size={13} /> Abrir PDF
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleDownloadCurrent}
                    style={{ fontSize: '0.75rem', padding: '0.28rem 0.6rem', minHeight: '32px' }}
                  >
                    <Download size={13} /> Descargar
                  </button>
                </div>
              </div>
              <iframe
                src={blobUrl}
                title={activeAttachment.filename || 'Visor PDF'}
                style={{ width: '100%', height: '100%', minHeight: '55dvh', border: 'none', flex: 1, backgroundColor: '#525659' }}
              />
            </div>
          ) : previewKind === 'image' && blobUrl ? (
            <div style={{ flex: 1, overflow: 'auto', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.25rem', backgroundColor: 'rgba(15, 23, 42, 0.72)' }}>
              <img
                src={blobUrl}
                alt={activeAttachment.filename || 'Imagen adjunta'}
                style={{
                  maxWidth: zoom === 100 ? '100%' : 'none',
                  maxHeight: zoom === 100 ? '100%' : 'none',
                  width: zoom === 100 ? 'auto' : `${zoom}%`,
                  transform: rotation ? `rotate(${rotation}deg)` : 'none',
                  transition: 'transform 0.18s ease',
                  borderRadius: '6px',
                  boxShadow: '0 8px 28px rgba(0, 0, 0, 0.35)',
                  backgroundColor: '#ffffff'
                }}
              />
            </div>
          ) : previewKind === 'docx' ? (
            <div style={{ flex: 1, overflow: 'auto', WebkitOverflowScrolling: 'touch', padding: 'clamp(0.65rem, 2.5vw, 1.25rem)', backgroundColor: '#334155' }}>
              <div
                style={{
                  maxWidth: '860px',
                  margin: '0 auto',
                  backgroundColor: '#ffffff',
                  color: '#0f172a',
                  borderRadius: '8px',
                  padding: 'clamp(1rem, 3.5vw, 2.5rem)',
                  boxShadow: '0 8px 28px rgba(0, 0, 0, 0.28)',
                  fontFamily: 'Calibri, Arial, Helvetica, sans-serif',
                  fontSize: `${Math.round((14 * zoom) / 100)}px`,
                  lineHeight: 1.5,
                  wordBreak: 'break-word',
                  overflowX: 'auto',
                  WebkitOverflowScrolling: 'touch'
                }}
                dangerouslySetInnerHTML={{ __html: docxHtml }}
              />
            </div>
          ) : previewKind === 'doc' && legacyDocResult ? (
            legacyDocResult.mode === 'html' ? (
              <div style={{ flex: 1, overflow: 'auto', WebkitOverflowScrolling: 'touch', padding: 'clamp(0.65rem, 2.5vw, 1.25rem)', backgroundColor: '#334155' }}>
                <div
                  style={{
                    maxWidth: '860px',
                    margin: '0 auto',
                    backgroundColor: '#ffffff',
                    color: '#0f172a',
                    borderRadius: '8px',
                    padding: 'clamp(1rem, 3.5vw, 2.5rem)',
                    boxShadow: '0 8px 28px rgba(0, 0, 0, 0.28)',
                    fontFamily: 'Arial, Helvetica, sans-serif',
                    fontSize: `${Math.round((14 * zoom) / 100)}px`,
                    wordBreak: 'break-word',
                    overflowX: 'auto',
                    WebkitOverflowScrolling: 'touch'
                  }}
                  dangerouslySetInnerHTML={{ __html: legacyDocResult.html }}
                />
              </div>
            ) : legacyDocResult.mode === 'text' ? (
              <pre style={{ flex: 1, margin: 0, padding: '1.2rem', overflow: 'auto', fontSize: '0.83rem', fontFamily: 'monospace', whiteSpace: 'pre-wrap' }}>
                {legacyDocResult.text}
              </pre>
            ) : (
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '1rem', padding: '2rem', textAlign: 'center' }}>
                <FileText size={44} style={{ color: 'var(--color-primary)' }} />
                <div style={{ maxWidth: '480px', fontSize: '0.88rem', color: 'var(--color-text-light)' }}>
                  {legacyDocResult.message}
                </div>
                <button type="button" className="btn btn-primary" onClick={handleDownloadCurrent}>
                  <Download size={16} /> Descargar {activeAttachment.filename}
                </button>
              </div>
            )
          ) : previewKind === 'spreadsheet' && spreadsheetData ? (
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              <div
                style={{
                  padding: '0.55rem 0.9rem',
                  borderBottom: '1px solid var(--color-border)',
                  backgroundColor: 'var(--color-surface)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '0.6rem',
                  flexWrap: 'wrap'
                }}
              >
                <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                  {spreadsheetData.sheets.map((sh, sIdx) => (
                    <button
                      key={sh.name}
                      type="button"
                      onClick={() => setActiveSheetIdx(sIdx)}
                      className={`btn ${activeSheetIdx === sIdx ? 'btn-primary' : 'btn-outline'}`}
                      style={{ fontSize: '0.76rem', padding: '0.28rem 0.65rem' }}
                    >
                      {sh.name} ({sh.totalRows})
                    </button>
                  ))}
                </div>

                <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <div style={{ position: 'relative', minWidth: 0, flex: '1 1 min(100%, 170px)' }}>
                    <Search size={14} style={{ position: 'absolute', left: '0.6rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-light)' }} />
                    <input
                      type="text"
                      className="form-input"
                      placeholder="Filtrar filas..."
                      value={sheetSearch}
                      onChange={(e) => setSheetSearch(e.target.value)}
                      style={{ marginBottom: 0, paddingLeft: '1.9rem', fontSize: '0.78rem', minHeight: '30px' }}
                    />
                  </div>
                  {activeSheet && activeSheet.rows.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={async () => {
                        const rowsHtml = filteredSheetRows.map((r, idx) => (
                          `<tr>${r.map((c) => (idx === 0 ? `<th>${escapeHtml(c)}</th>` : `<td>${escapeHtml(c)}</td>`)).join('')}</tr>`
                        )).join('');
                        const cp = await copyRichTableToClipboard({ html: `<table>${rowsHtml}</table>` });
                        if (cp.ok) toast.success('Hoja copiada al portapapeles (lista para pegar en Excel o Correo).');
                        else toast.error(cp.error);
                      }}
                      style={{ fontSize: '0.76rem', padding: '0.3rem 0.65rem', minHeight: '30px' }}
                    >
                      <ClipboardCopy size={13} /> Copiar hoja
                    </button>
                  )}
                </div>
              </div>

              <div style={{ flex: 1, overflow: 'auto', backgroundColor: '#ffffff', color: '#0f172a' }}>
                {!activeSheet || filteredSheetRows.length === 0 ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: '#64748b', fontSize: '0.86rem' }}>
                    Esta hoja no contiene celdas con datos.
                  </div>
                ) : (
                  <table style={{ borderCollapse: 'collapse', width: 'max-content', minWidth: '100%', fontSize: '0.78rem' }}>
                    <thead>
                      <tr>
                        <th style={{ position: 'sticky', top: 0, backgroundColor: '#e2e8f0', border: '1px solid #cbd5e1', padding: '0.38rem 0.5rem', color: '#475569', width: '42px', textAlign: 'center' }}>
                          #
                        </th>
                        {filteredSheetRows[0].map((cell, cIdx) => (
                          <th
                            key={`h-${cIdx}`}
                            style={{
                              position: 'sticky',
                              top: 0,
                              backgroundColor: '#f1f5f9',
                              color: '#0f172a',
                              border: '1px solid #cbd5e1',
                              padding: '0.42rem 0.65rem',
                              fontWeight: 700,
                              textAlign: 'left',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            {cell || `Col ${cIdx + 1}`}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredSheetRows.slice(1).map((row, rIdx) => (
                        <tr key={`r-${rIdx}`} style={{ backgroundColor: rIdx % 2 === 1 ? '#f8fafc' : '#ffffff' }}>
                          <td style={{ border: '1px solid #cbd5e1', padding: '0.32rem 0.45rem', textAlign: 'center', color: '#64748b', backgroundColor: '#f1f5f9', fontSize: '0.72rem' }}>
                            {rIdx + 2}
                          </td>
                          {row.map((cell, cIdx) => (
                            <td
                              key={`c-${rIdx}-${cIdx}`}
                              style={{
                                border: '1px solid #e2e8f0',
                                padding: '0.34rem 0.65rem',
                                color: '#1e293b',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {activeSheet?.truncated && (
                  <div style={{ padding: '0.6rem 1rem', backgroundColor: '#fef9c3', color: '#854d0e', fontSize: '0.76rem', borderTop: '1px solid #fde047' }}>
                    Mostrando las primeras {activeSheet.rows.length} filas de {activeSheet.totalRows}. Descarga el archivo para abrir la totalidad en Excel.
                  </div>
                )}
              </div>
            </div>
          ) : (previewKind === 'json' || previewKind === 'text') ? (
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              <div style={{ padding: '0.45rem 0.9rem', borderBottom: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)', display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={async () => {
                    const cp = await copyRichTableToClipboard({ plainText: textContent });
                    if (cp.ok) toast.success('Contenido copiado al portapapeles.');
                    else toast.error(cp.error);
                  }}
                  style={{ fontSize: '0.75rem', padding: '0.26rem 0.6rem' }}
                >
                  <ClipboardCopy size={13} /> Copiar texto
                </button>
              </div>
              <pre
                style={{
                  flex: 1,
                  margin: 0,
                  padding: '1rem 1.2rem',
                  overflow: 'auto',
                  fontSize: '0.81rem',
                  lineHeight: 1.5,
                  fontFamily: '"Courier New", Consolas, monospace',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  color: 'var(--color-text)'
                }}
              >
                {textContent || '(Archivo vacío)'}
              </pre>
            </div>
          ) : previewKind === 'html' ? (
            <iframe
              sandbox=""
              srcDoc={`<!doctype html><html lang="es"><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;padding:16px;color:#0f172a;margin:0;}</style></head><body>${sanitizePreviewHtml(textContent)}</body></html>`}
              title={activeAttachment.filename || 'Vista HTML'}
              style={{ width: '100%', height: '100%', border: 'none', flex: 1, backgroundColor: '#ffffff' }}
            />
          ) : previewKind === 'zip' ? (
            <div style={{ flex: 1, overflow: 'auto', padding: '1.1rem' }}>
              <div style={{ fontWeight: 700, fontSize: '0.88rem', marginBottom: '0.7rem' }}>
                Archivos contenidos en el ZIP ({zipEntries.length})
              </div>
              {zipEntries.length === 0 ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
                  El archivo ZIP no contiene ficheros.
                </div>
              ) : (
                <div className="table-container">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Archivo / Ruta</th>
                        <th>Tamaño</th>
                        <th style={{ textAlign: 'right' }}>Acciones</th>
                      </tr>
                    </thead>
                    <tbody>
                      {zipEntries.map((entry) => (
                        <tr key={entry.path}>
                          <td style={{ fontSize: '0.82rem', wordBreak: 'break-all' }}>{entry.path}</td>
                          <td style={{ fontSize: '0.78rem', whiteSpace: 'nowrap' }}>{formatBytes(entry.size)}</td>
                          <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <div style={{ display: 'inline-flex', gap: '0.4rem' }}>
                              {entry.previewKind !== 'binary' && (
                                <button
                                  type="button"
                                  className="btn btn-outline"
                                  onClick={() => setNestedAttachment({
                                    filename: entry.filename,
                                    contentType: inferMimeType(entry.filename, ''),
                                    size: entry.size,
                                    bytes: entry.bytes
                                  })}
                                  style={{ fontSize: '0.74rem', padding: '0.24rem 0.55rem' }}
                                >
                                  <Eye size={13} /> Visualizar
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-outline"
                                onClick={() => triggerBrowserDownload(entry.bytes, entry.filename)}
                                style={{ fontSize: '0.74rem', padding: '0.24rem 0.55rem' }}
                              >
                                <Download size={13} /> Descargar
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : previewKind === 'audio' && blobUrl ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>
              <audio controls src={blobUrl} style={{ width: 'min(480px, 90%)' }} />
            </div>
          ) : previewKind === 'video' && blobUrl ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem', backgroundColor: '#000000' }}>
              <video controls src={blobUrl} style={{ maxWidth: '100%', maxHeight: '100%' }} />
            </div>
          ) : (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '0.9rem', padding: '2rem', textAlign: 'center' }}>
              <File size={46} style={{ color: 'var(--color-primary)' }} />
              <div style={{ fontWeight: 700, fontSize: '0.98rem' }}>
                {activeAttachment.filename}
              </div>
              <div style={{ fontSize: '0.84rem', color: 'var(--color-text-light)', maxWidth: '440px' }}>
                Este formato ({activeAttachment.contentType || 'binario'}) no tiene representación directa en el navegador, pero ya está listo para descargarse.
              </div>
              <button type="button" className="btn btn-primary" onClick={handleDownloadCurrent}>
                <Download size={16} /> Descargar archivo ({formatBytes(loadedBytes?.byteLength ?? activeAttachment.size)})
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

export default EmailAttachmentPreviewModal;
