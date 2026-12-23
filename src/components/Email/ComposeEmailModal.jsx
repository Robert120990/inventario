import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import DOMPurify from 'dompurify';
import { Send, X, RefreshCw, Mail } from 'lucide-react';
import { toast } from 'react-hot-toast';
import RichEmailEditor from './RichEmailEditor';
import EmailAttachmentsBox from './EmailAttachmentsBox';
import {
  MAX_EMAIL_ATTACHMENTS,
  MAX_EMAIL_TOTAL_BYTES,
  plainTextToHtml,
  htmlToPlainText,
  wrapEmailHtmlDocument,
  validateClientFile,
  estimateInlineDataImagesBytes,
  escapeHtml
} from '../../utils/emailHtmlUtils';
import { mergeRecipientEmail } from '../../utils/emailSettingsUtils';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const getAuthHeaders = (includeJson = true) => {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('inv_token') : null;
  return {
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
};

const readFileAsBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    const result = String(reader.result || '');
    const commaIdx = result.indexOf(',');
    resolve({
      filename: file.name,
      contentType: file.type || 'application/octet-stream',
      contentBase64: commaIdx >= 0 ? result.slice(commaIdx + 1) : result,
      size: file.size
    });
  };
  reader.onerror = () => reject(new Error(`No se pudo leer "${file.name}".`));
  reader.readAsDataURL(file);
});

const ComposeEmailModal = ({ isOpen, onClose, onSent, replyTo = null, signature = '', emailConfig = null }) => {
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [subject, setSubject] = useState('');
  const [bodyHtml, setBodyHtml] = useState('');
  const [initialHtml, setInitialHtml] = useState('');
  const [editorResetKey, setEditorResetKey] = useState(0);
  const [attachments, setAttachments] = useState([]);
  const [saveToSent, setSaveToSent] = useState(true);
  const [sending, setSending] = useState(false);
  const [contactTarget, setContactTarget] = useState('to');

  const maxFiles = Math.min(Number(emailConfig?.globalSettings?.maxAttachmentsCount || MAX_EMAIL_ATTACHMENTS), MAX_EMAIL_ATTACHMENTS);
  const maxTotalBytes = Math.min(Number(emailConfig?.globalSettings?.maxAttachmentMb || 10) * 1024 * 1024, MAX_EMAIL_TOTAL_BYTES);
  const contacts = Array.isArray(emailConfig?.contacts) ? emailConfig.contacts : [];

  useEffect(() => {
    if (!isOpen) return;
    const effectiveSigText = signature || emailConfig?.signature || emailConfig?.globalSettings?.defaultSignature || '';
    const effectiveSigHtml = emailConfig?.signature_html
      || (effectiveSigText ? `<p style="margin: 12px 0 8px 0; color: #475569;">--<br>${escapeHtml(effectiveSigText).replace(/\r\n?|\n/g, '<br>')}</p>` : '')
      || emailConfig?.globalSettings?.defaultSignatureHtml
      || '';
    const sigHtml = effectiveSigHtml ? `<div style="margin-top: 12px;">${effectiveSigHtml}</div>` : '';
    const defaultSave = typeof emailConfig?.preferences?.saveToSent === 'boolean'
      ? emailConfig.preferences.saveToSent
      : (typeof emailConfig?.globalSettings?.defaultSaveToSent === 'boolean' ? emailConfig.globalSettings.defaultSaveToSent : true);

    setSaveToSent(defaultSave);

    let nextInitialHtml = '';
    if (replyTo) {
      const fromAddr = replyTo.from?.[0]?.address || '';
      const origSubj = replyTo.subject || '';
      setTo(fromAddr);
      setCc('');
      setBcc(emailConfig?.default_bcc || '');
      setSubject(/^re:/i.test(origSubj) ? origSubj : `Re: ${origSubj}`);

      const quotedDate = replyTo.date ? new Date(replyTo.date).toLocaleString('es-SV') : '';
      const quotedBody = replyTo.html
        ? DOMPurify.sanitize(String(replyTo.html), {
          FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
          FORBID_ATTR: ['onerror', 'onload', 'onclick']
        })
        : plainTextToHtml(replyTo.text || '');

      const quoteBlock = quotedBody
        ? `<blockquote style="margin: 12px 0 0 0; padding: 8px 12px; border-left: 3px solid #cbd5e1; color: #475569;">
            <p style="margin: 0 0 6px 0; font-size: 12px;"><strong>Mensaje original (${escapeHtml(quotedDate)}):</strong></p>
            ${quotedBody}
          </blockquote>`
        : '';

      nextInitialHtml = `<p><br></p>${sigHtml}${quoteBlock}`;
    } else {
      setTo('');
      setCc('');
      setBcc(emailConfig?.default_bcc || '');
      setSubject('');
      nextInitialHtml = sigHtml ? `<p><br></p>${sigHtml}` : '';
    }
    setInitialHtml(nextInitialHtml);
    setBodyHtml(nextInitialHtml);
    setEditorResetKey((k) => k + 1);
    setAttachments([]);
  }, [isOpen, replyTo, signature, emailConfig]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && !sending) onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, sending, onClose]);

  const inlineImageBytes = useMemo(() => estimateInlineDataImagesBytes(bodyHtml), [bodyHtml]);

  const handleAddFiles = useCallback(async (fileList) => {
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;

    const currentSnapshot = [...attachments];
    const accepted = [];
    for (const file of incoming) {
      const check = validateClientFile(file, [...currentSnapshot, ...accepted], {
        reservedBytes: inlineImageBytes
      });
      if (!check.valid) {
        toast.error(check.error);
        continue;
      }
      accepted.push(file);
    }

    if (accepted.length === 0) return;
    try {
      const loaded = await Promise.all(accepted.map(readFileAsBase64));
      setAttachments((prev) => [...prev, ...loaded]);
      toast.success(`${loaded.length} archivo(s) adjuntado(s).`);
    } catch (err) {
      toast.error(err.message);
    }
  }, [attachments, inlineImageBytes]);

  if (!isOpen) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!to.trim() || !subject.trim()) {
      toast.error('Destinatario y asunto son obligatorios.');
      return;
    }
    const attachedBytes = attachments.reduce((acc, f) => acc + Number(f.size || 0), 0);
    if (attachments.length > maxFiles) {
      toast.error(`Máximo ${maxFiles} archivos adjuntos por correo.`);
      return;
    }
    if (attachedBytes + inlineImageBytes > maxTotalBytes) {
      toast.error(`Los adjuntos e imágenes incrustadas exceden el límite máximo de ${(maxTotalBytes / (1024 * 1024)).toFixed(0)} MB.`);
      return;
    }

    setSending(true);
    try {
      const wrappedHtml = wrapEmailHtmlDocument(bodyHtml);
      const plainText = htmlToPlainText(bodyHtml);
      const res = await fetch(`${API_BASE_URL}/api/email/send`, {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          to: to.trim(),
          cc: cc.trim() || undefined,
          bcc: bcc.trim() || undefined,
          subject: subject.trim(),
          text: plainText,
          html: wrappedHtml || undefined,
          entityType: 'email',
          attachments,
          saveToSent
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        toast.error(data.error || 'No se pudo enviar el correo.');
        return;
      }
      toast.success(data.savedToSent ? 'Correo enviado y guardado en Enviados.' : 'Correo enviado exitosamente.');
      onSent?.();
      onClose?.();
    } catch {
      toast.error('Error de conexión al enviar correo.');
    } finally {
      setSending(false);
    }
  };

  return createPortal(
    <div
      className="modal-overlay"
      onClick={() => { if (!sending) onClose?.(); }}
      style={{ zIndex: 1300 }}
    >
      <div
        className="modal-content modal-shell-flex"
        role="dialog"
        aria-modal="true"
        aria-labelledby="compose-email-title"
        style={{
          maxWidth: '780px',
          width: '96%',
          maxHeight: '92vh',
          padding: 0,
          backgroundColor: 'var(--color-card)',
          borderRadius: 'var(--radius-xl)',
          border: '1px solid var(--color-border)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="modal-shell-header"
          style={{
            padding: '0.95rem 1.35rem',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <Mail size={19} style={{ color: 'var(--color-primary)' }} />
            <h2 id="compose-email-title" style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>
              {replyTo ? 'Responder Correo' : 'Redactar Nuevo Correo'}
            </h2>
          </div>
          <button
            type="button"
            className="btn btn-outline"
            onClick={onClose}
            disabled={sending}
            aria-label="Cerrar redacción"
            style={{ padding: '0.38rem', minWidth: '36px', minHeight: '36px' }}
          >
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <div className="modal-scroll-body" style={{ padding: '1.1rem 1.35rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label" htmlFor="compose-to">Para *</label>
              <input
                id="compose-to"
                type="text"
                className="form-input"
                placeholder="destinatario@empresa.com"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                required
                style={{ marginBottom: 0 }}
              />
            </div>

            {contacts.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center', fontSize: '0.74rem' }}>
                <span style={{ color: 'var(--color-text-light)', fontWeight: 600 }}>Contactos rápidos:</span>
                <select
                  aria-label="Campo destino del contacto"
                  className="form-select"
                  value={contactTarget}
                  onChange={(e) => setContactTarget(e.target.value)}
                  style={{ width: 'auto', minHeight: '28px', padding: '0.15rem 0.45rem', fontSize: '0.74rem', marginBottom: 0 }}
                >
                  <option value="to">Para</option>
                  <option value="cc">CC</option>
                  <option value="bcc">CCO</option>
                </select>
                {contacts.slice(0, 12).map((c) => (
                  <button
                    key={c.id || c.email}
                    type="button"
                    className="btn btn-outline"
                    onClick={() => {
                      if (contactTarget === 'cc') setCc((prev) => mergeRecipientEmail(prev, c.email));
                      else if (contactTarget === 'bcc') setBcc((prev) => mergeRecipientEmail(prev, c.email));
                      else setTo((prev) => mergeRecipientEmail(prev, c.email));
                    }}
                    title={c.email}
                    style={{ padding: '0.15rem 0.5rem', fontSize: '0.72rem', minHeight: '26px' }}
                  >
                    + {c.name || c.email}
                  </button>
                ))}
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', gap: '0.75rem' }}>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="compose-cc">CC</label>
                <input
                  id="compose-cc"
                  type="text"
                  className="form-input"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                  style={{ marginBottom: 0 }}
                />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="compose-bcc">CCO</label>
                <input
                  id="compose-bcc"
                  type="text"
                  className="form-input"
                  value={bcc}
                  onChange={(e) => setBcc(e.target.value)}
                  style={{ marginBottom: 0 }}
                />
              </div>
            </div>

            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label" htmlFor="compose-subject">Asunto *</label>
              <input
                id="compose-subject"
                type="text"
                className="form-input"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                required
                style={{ marginBottom: 0 }}
              />
            </div>

            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Mensaje</label>
              <RichEmailEditor
                initialHtml={initialHtml}
                resetKey={editorResetKey}
                onChange={setBodyHtml}
                onFilesAdded={handleAddFiles}
                minHeight={210}
              />
            </div>

            <EmailAttachmentsBox
              files={attachments}
              onAddFiles={handleAddFiles}
              onRemoveFile={(idx) => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
              inlineImageBytes={inlineImageBytes}
              maxFiles={maxFiles}
              maxTotalBytes={maxTotalBytes}
            />

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.78rem', cursor: 'pointer', alignSelf: 'flex-start' }}>
              <input
                type="checkbox"
                checked={saveToSent}
                onChange={(e) => setSaveToSent(e.target.checked)}
              />
              Guardar en Enviados (IMAP)
            </label>
          </div>

          <div
            className="modal-shell-footer"
            style={{
              padding: '0.9rem 1.35rem',
              borderTop: '1px solid var(--color-border)',
              backgroundColor: 'var(--color-surface)',
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '0.55rem',
              flexWrap: 'wrap'
            }}
          >
            <button type="button" className="btn btn-outline" onClick={onClose} disabled={sending}>
              Cancelar
            </button>
            <button type="submit" className="btn btn-primary" disabled={sending}>
              {sending ? <RefreshCw size={16} className="spin" /> : <Send size={16} />}
              {sending ? 'Enviando...' : 'Enviar Correo'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

export default ComposeEmailModal;
