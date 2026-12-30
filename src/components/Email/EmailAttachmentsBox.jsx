import React, { useState, useEffect, useRef, useImperativeHandle } from 'react';
import {
  Paperclip, UploadCloud, Trash2, FileSpreadsheet,
  FileText, File, Image as ImageIcon, Eye, Download, X
} from 'lucide-react';
import { MAX_EMAIL_ATTACHMENTS, MAX_EMAIL_TOTAL_BYTES } from '../../utils/emailHtmlUtils';
import { base64ToUint8Array, triggerBrowserDownload } from '../../utils/attachmentPreviewUtils';
import EmailAttachmentPreviewModal from './EmailAttachmentPreviewModal';

const formatFileSize = (bytes) => {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};

const renderFileIcon = (file, compact = false) => {
  const name = String(file?.filename || '').toLowerCase();
  const type = String(file?.contentType || '').toLowerCase();
  if (type.startsWith('image/') && file?.contentBase64 && !compact) {
    return (
      <img
        src={`data:${file.contentType};base64,${file.contentBase64}`}
        alt={file.filename}
        className="rich-email-att-thumb"
      />
    );
  }
  if (type.startsWith('image/')) return <ImageIcon size={15} style={{ color: '#8b5cf6', flexShrink: 0 }} />;
  if (/\.(xlsx|xls|csv)$/i.test(name)) return <FileSpreadsheet size={15} style={{ color: '#10b981', flexShrink: 0 }} />;
  if (/\.(pdf|doc|docx|txt)$/i.test(name)) return <FileText size={15} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />;
  return <File size={15} style={{ color: 'var(--color-text-light)', flexShrink: 0 }} />;
};

const EmailAttachmentsBox = ({
  files = [],
  onAddFiles,
  onRemoveFile,
  reservedCount = 0,
  reservedBytes = 0,
  inlineImageBytes = 0,
  maxFiles = MAX_EMAIL_ATTACHMENTS,
  maxTotalBytes = MAX_EMAIL_TOTAL_BYTES,
  label = 'Adjuntar archivos (arrastra, pega o selecciona)',
  compact = false,
  ref = null
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const [previewIdx, setPreviewIdx] = useState(null);
  const inputRef = useRef(null);

  useImperativeHandle(ref, () => ({
    openPicker: () => inputRef.current?.click()
  }), []);

  const attachedBytes = files.reduce((acc, f) => acc + Number(f?.size || 0), 0);
  const totalBytes = attachedBytes + Number(reservedBytes || 0) + Number(inlineImageBytes || 0);
  const totalCount = files.length + Number(reservedCount || 0);
  const pct = Math.min(100, Math.round((totalBytes / maxTotalBytes) * 100));
  const quotaColor = totalBytes > maxTotalBytes
    ? 'var(--color-danger)'
    : (pct >= 80 ? 'var(--color-warning)' : 'var(--color-primary)');
  const maxMbLabel = (maxTotalBytes / (1024 * 1024)).toFixed(0);

  const handleSelectFiles = (e) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    if (picked.length > 0 && typeof onAddFiles === 'function') {
      onAddFiles(picked);
    }
  };

  const handleDragOver = (e) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      if (!isDragging) setIsDragging(true);
    }
  };

  useEffect(() => {
    if (!isDragging) return undefined;
    const clearDrag = () => setIsDragging(false);
    window.addEventListener('drop', clearDrag, true);
    window.addEventListener('dragend', clearDrag, true);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('drop', clearDrag, true);
      window.removeEventListener('dragend', clearDrag, true);
      window.removeEventListener('blur', clearDrag);
    };
  }, [isDragging]);

  const handleDragLeave = (e) => {
    if (e.currentTarget && e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) {
      return;
    }
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    const dropped = Array.from(e.dataTransfer?.files || []);
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (dropped.length > 0 && typeof onAddFiles === 'function') {
      onAddFiles(dropped);
    }
  };

  if (compact) {
    return (
      <>
        <input
          ref={inputRef}
          type="file"
          multiple
          onChange={handleSelectFiles}
          style={{ display: 'none' }}
        />

        {files.length > 0 && (
          <div className="email-compose-attach-tray">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.72rem', color: 'var(--color-text-light)', flexWrap: 'wrap', gap: '0.35rem' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontWeight: 700, color: 'var(--color-text)' }}>
                <Paperclip size={13} style={{ color: 'var(--color-primary)' }} />
                Adjuntos ({totalCount}/{maxFiles})
              </span>
              <span>
                <strong style={{ color: quotaColor }}>{formatFileSize(totalBytes)} / {maxMbLabel} MB</strong>
                {inlineImageBytes > 0 ? ` (incl. ${formatFileSize(inlineImageBytes)} img)` : ''}
              </span>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {files.map((f, idx) => (
                <div key={`${f.filename}-${idx}`} className="rich-email-att-chip">
                  {renderFileIcon(f, true)}
                  <button
                    type="button"
                    onClick={() => setPreviewIdx(idx)}
                    title={`Visualizar ${f.filename}`}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'var(--color-text)',
                      fontWeight: 600,
                      fontSize: '0.75rem',
                      cursor: 'pointer',
                      maxWidth: '185px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {f.filename}
                  </button>
                  <span style={{ fontSize: '0.69rem', color: 'var(--color-text-muted)', flexShrink: 0 }}>
                    {formatFileSize(f.size)}
                  </span>
                  {f.contentBase64 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setPreviewIdx(idx)}
                        title="Previsualizar archivo"
                        aria-label={`Visualizar ${f.filename}`}
                        style={{ background: 'none', border: 'none', padding: '2px', color: 'var(--color-primary)', cursor: 'pointer', display: 'inline-flex' }}
                      >
                        <Eye size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => triggerBrowserDownload(base64ToUint8Array(f.contentBase64), f.filename, f.contentType)}
                        title="Descargar archivo"
                        aria-label={`Descargar ${f.filename}`}
                        style={{ background: 'none', border: 'none', padding: '2px', color: 'var(--color-text-light)', cursor: 'pointer', display: 'inline-flex' }}
                      >
                        <Download size={13} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => onRemoveFile?.(idx)}
                    title="Quitar adjunto"
                    aria-label={`Quitar ${f.filename}`}
                    style={{ background: 'none', border: 'none', padding: '2px', color: 'var(--color-danger)', cursor: 'pointer', display: 'inline-flex' }}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>

            <div style={{ width: '100%', height: '3px', borderRadius: '999px', backgroundColor: 'var(--color-border)', overflow: 'hidden' }}>
              <div style={{ width: `${pct}%`, height: '100%', backgroundColor: quotaColor, transition: 'width 0.2s ease' }} />
            </div>
          </div>
        )}

        <EmailAttachmentPreviewModal
          isOpen={previewIdx !== null && Boolean(files[previewIdx])}
          onClose={() => setPreviewIdx(null)}
          attachment={previewIdx !== null ? files[previewIdx] : null}
          attachmentIndex={previewIdx ?? 0}
          allAttachments={files}
          onSelectAttachment={(nextIdx) => setPreviewIdx(nextIdx)}
        />
      </>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
      <div
        className={`rich-email-dropzone${isDragging ? ' dragging' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={() => inputRef.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        aria-label={label}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          onChange={handleSelectFiles}
          style={{ display: 'none' }}
        />
        <UploadCloud size={18} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--color-text)' }}>
            {label}
          </div>
          <div style={{ fontSize: '0.72rem', color: 'var(--color-text-light)' }}>
            PDF, Excel, Word, CSV, imágenes, ZIP · Máx. {maxFiles} archivos / {maxMbLabel} MB total
          </div>
        </div>
        <span className="btn btn-outline" style={{ fontSize: '0.74rem', padding: '0.28rem 0.65rem', pointerEvents: 'none', whiteSpace: 'nowrap' }}>
          <Paperclip size={13} /> Explorar
        </span>
      </div>

      {/* Resumen de cuota y barra de progreso */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.72rem', color: 'var(--color-text-light)', flexWrap: 'wrap', gap: '0.25rem' }}>
          <span>
            Archivos: <strong style={{ color: totalCount > maxFiles ? 'var(--color-danger)' : 'var(--color-text)' }}>{totalCount} / {maxFiles}</strong>
            {reservedCount > 0 ? ` (${reservedCount} del documento)` : ''}
          </span>
          <span>
            Peso: <strong style={{ color: quotaColor }}>{formatFileSize(totalBytes)} / {maxMbLabel} MB</strong>
            {inlineImageBytes > 0 ? ` (incl. ${formatFileSize(inlineImageBytes)} en imágenes)` : ''}
          </span>
        </div>
        <div style={{ width: '100%', height: '5px', borderRadius: '999px', backgroundColor: 'var(--color-border)', overflow: 'hidden' }}>
          <div
            style={{
              width: `${pct}%`,
              height: '100%',
              backgroundColor: quotaColor,
              transition: 'width 0.2s ease'
            }}
          />
        </div>
      </div>

      {/* Lista de archivos adjuntos con vista previa en navegador y descarga */}
      {files.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
          {files.map((f, idx) => (
            <div key={`${f.filename}-${idx}`} className="rich-email-att-item">
              {renderFileIcon(f)}
              <button
                type="button"
                onClick={() => setPreviewIdx(idx)}
                title={`Visualizar ${f.filename}`}
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  background: 'none',
                  border: 'none',
                  color: 'var(--color-text)',
                  textAlign: 'left',
                  cursor: 'pointer',
                  padding: 0,
                  fontSize: '0.78rem'
                }}
              >
                {f.filename}{' '}
                <span style={{ color: 'var(--color-text-light)' }}>({formatFileSize(f.size)})</span>
              </button>
              {f.contentBase64 && (
                <>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => setPreviewIdx(idx)}
                    title="Visualizar archivo en el navegador"
                    aria-label={`Visualizar ${f.filename}`}
                    style={{ padding: '0.2rem 0.45rem', minHeight: '28px', flexShrink: 0, fontSize: '0.72rem' }}
                  >
                    <Eye size={13} /> Ver
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => triggerBrowserDownload(base64ToUint8Array(f.contentBase64), f.filename, f.contentType)}
                    title="Descargar archivo"
                    aria-label={`Descargar ${f.filename}`}
                    style={{ padding: '0.2rem 0.42rem', minHeight: '28px', flexShrink: 0 }}
                  >
                    <Download size={13} />
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => onRemoveFile?.(idx)}
                aria-label={`Quitar ${f.filename}`}
                title="Quitar adjunto"
                style={{ padding: '0.2rem 0.42rem', minHeight: '28px', flexShrink: 0, color: 'var(--color-danger)' }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      <EmailAttachmentPreviewModal
        isOpen={previewIdx !== null && Boolean(files[previewIdx])}
        onClose={() => setPreviewIdx(null)}
        attachment={previewIdx !== null ? files[previewIdx] : null}
        attachmentIndex={previewIdx ?? 0}
        allAttachments={files}
        onSelectAttachment={(nextIdx) => setPreviewIdx(nextIdx)}
      />
    </div>
  );
};

export default EmailAttachmentsBox;
