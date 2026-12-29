import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Mail, Send, X, Paperclip, AlertCircle, CheckCircle2,
  Settings as SettingsIcon, RefreshCw, WifiOff
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import EmailConfigModal from './EmailConfigModal';
import RichEmailEditor from './RichEmailEditor';
import EmailAttachmentsBox from './EmailAttachmentsBox';
import EmailRecipientsInput from './EmailRecipientsInput';
import {
  MAX_EMAIL_ATTACHMENTS,
  MAX_EMAIL_TOTAL_BYTES,
  plainTextToHtml,
  htmlToPlainText,
  wrapEmailHtmlDocument,
  validateClientFile,
  estimateInlineDataImagesBytes,
  copyRichTableToClipboard
} from '../../utils/emailHtmlUtils';
import {
  resolveDocumentEmailDefaults,
  mergeRecipientEmail,
  splitRecipientTokens,
  emailApiFetch,
  safeReadJson,
  sortContactsByPriority
} from '../../utils/emailSettingsUtils';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const readFileAsBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    const result = String(reader.result || '');
    const commaIdx = result.indexOf(',');
    const contentBase64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
    resolve({
      filename: file.name,
      contentType: file.type || 'application/octet-stream',
      contentBase64,
      size: file.size
    });
  };
  reader.onerror = () => reject(new Error(`No se pudo leer "${file.name}".`));
  reader.readAsDataURL(file);
});

const SendDocumentEmailModal = ({
  isOpen,
  onClose,
  title = 'Enviar Documento por Correo',
  entityType = 'email',
  entityId = null,
  defaultSubject = '',
  defaultBody = '',
  defaultTo = '',
  attachmentOptions = [],
  documentTableHtml = '',
  templateVariables = {}
}) => {
  const { users = [] } = useInventory();
  const [config, setConfig] = useState(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [showConfigModal, setShowConfigModal] = useState(false);

  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [pendingTo, setPendingTo] = useState('');
  const [pendingCc, setPendingCc] = useState('');
  const [pendingBcc, setPendingBcc] = useState('');
  const [subject, setSubject] = useState('');
  const [bodyHtml, setBodyHtml] = useState('');
  const [initialHtml, setInitialHtml] = useState('');
  const [editorResetKey, setEditorResetKey] = useState(0);
  const [selectedIds, setSelectedIds] = useState({});
  const [extraFiles, setExtraFiles] = useState([]);
  const [sending, setSending] = useState(false);
  const [saveToSent, setSaveToSent] = useState(true);
  const [contactTarget, setContactTarget] = useState('to');
  const wasOpenRef = useRef(false);
  const latestInitPropsRef = useRef({
    entityType,
    defaultSubject,
    defaultBody,
    defaultTo,
    attachmentOptions,
    documentTableHtml,
    templateVariables
  });

  useEffect(() => {
    latestInitPropsRef.current = {
      entityType,
      defaultSubject,
      defaultBody,
      defaultTo,
      attachmentOptions,
      documentTableHtml,
      templateVariables
    };
  }, [entityType, defaultSubject, defaultBody, defaultTo, attachmentOptions, documentTableHtml, templateVariables]);

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  const maxFiles = Math.min(Number(config?.globalSettings?.maxAttachmentsCount || MAX_EMAIL_ATTACHMENTS), MAX_EMAIL_ATTACHMENTS);
  const maxTotalBytes = Math.min(Number(config?.globalSettings?.maxAttachmentMb || 10) * 1024 * 1024, MAX_EMAIL_TOTAL_BYTES);
  const rawContacts = config?.contacts;
  const contacts = useMemo(() => {
    const base = Array.isArray(rawContacts) ? [...rawContacts] : [];
    const seen = new Set(base.map((c) => String(c?.email || '').toLowerCase()).filter(Boolean));
    for (const u of (Array.isArray(users) ? users : [])) {
      const addr = String(u?.email || '').trim();
      if (u?.isActive !== false && addr && !seen.has(addr.toLowerCase())) {
        seen.add(addr.toLowerCase());
        base.push({
          id: `usr-${u.id}`,
          name: u.username || addr,
          email: addr,
          category: 'Usuario Sistema'
        });
      }
    }
    return sortContactsByPriority(base);
  }, [rawContacts, users]);

  const fetchEmailConfig = useCallback(async () => {
    setLoadingConfig(true);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/config`);
      if (!res.ok) {
        setConfig({ isConfigured: false });
        return null;
      }
      const data = await safeReadJson(res);
      if (data._nonJson) {
        setConfig({ isConfigured: false });
        return null;
      }
      setConfig(data);
      return data;
    } catch {
      setConfig({ isConfigured: false });
      return null;
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return undefined;
    }
    if (wasOpenRef.current) return undefined;
    wasOpenRef.current = true;

    let cancelled = false;
    const snap = latestInitPropsRef.current;
    const initialSelected = {};
    (snap.attachmentOptions || []).forEach((opt) => {
      initialSelected[opt.id] = opt.defaultChecked !== false;
    });
    setSelectedIds(initialSelected);
    setExtraFiles([]);
    setSubject(snap.defaultSubject || '');
    setBcc('');
    setPendingTo('');
    setPendingCc('');
    setPendingBcc('');

    const baseHtml = plainTextToHtml(snap.defaultBody || '');
    setInitialHtml(baseHtml);
    setBodyHtml(baseHtml);
    setEditorResetKey((k) => k + 1);

    fetchEmailConfig().then((cfg) => {
      if (cancelled) return;
      const resolved = resolveDocumentEmailDefaults({
        entityType: snap.entityType,
        config: cfg,
        defaultToOverride: snap.defaultTo,
        fallbackSubject: snap.defaultSubject,
        fallbackBody: snap.defaultBody,
        variables: snap.templateVariables,
        attachmentOptions: snap.attachmentOptions
      });
      setTo(resolved.to);
      setCc(resolved.cc);
      setBcc(resolved.bcc);
      setSubject(resolved.subject);
      setSaveToSent(resolved.saveToSent);
      setSelectedIds(resolved.selectedIds);
      const htmlWithTable = resolved.autoIncludeTable && snap.documentTableHtml
        ? `${resolved.bodyHtml}${snap.documentTableHtml}`
        : resolved.bodyHtml;
      setInitialHtml(htmlWithTable);
      setBodyHtml(htmlWithTable);
      setEditorResetKey((k) => k + 1);
    });

    return () => { cancelled = true; };
  }, [isOpen, fetchEmailConfig]);

  useEffect(() => {
    if (!isOpen || showConfigModal) return undefined;
    const handleKey = (e) => {
      if (e.key === 'Escape' && !sending) {
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, showConfigModal, sending, onClose]);

  const selectedGeneratedCount = useMemo(
    () => (attachmentOptions || []).filter((opt) => selectedIds[opt.id]).length,
    [attachmentOptions, selectedIds]
  );

  const inlineImageBytes = useMemo(() => estimateInlineDataImagesBytes(bodyHtml), [bodyHtml]);

  const handleAddExtraFiles = useCallback(async (fileList) => {
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;

    const currentSnapshot = [...extraFiles];
    const accepted = [];
    for (const file of incoming) {
      const check = validateClientFile(file, [...currentSnapshot, ...accepted], {
        reservedCount: selectedGeneratedCount,
        reservedBytes: inlineImageBytes,
        maxFiles,
        maxTotalBytes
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
      setExtraFiles((prev) => [...prev, ...loaded]);
      toast.success(`${loaded.length} archivo(s) adicional(es) agregado(s).`);
    } catch (err) {
      toast.error(err.message);
    }
  }, [extraFiles, selectedGeneratedCount, inlineImageBytes, maxFiles, maxTotalBytes]);

  if (!isOpen) return null;

  const toggleAttachment = (id) => {
    setSelectedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const removeExtraFile = (idx) => {
    setExtraFiles((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSend = async (e) => {
    e.preventDefault();
    if (!isOnline) {
      toast.error('Necesitas conexión a internet para enviar correos SMTP.');
      return;
    }
    if (!config?.isConfigured) {
      toast.error('Configura primero tu cuenta de correo IMAP/SMTP.');
      setShowConfigModal(true);
      return;
    }

    const pendingToParsed = splitRecipientTokens(pendingTo);
    const pendingCcParsed = splitRecipientTokens(pendingCc);
    const pendingBccParsed = splitRecipientTokens(pendingBcc);
    if (pendingToParsed.invalidTokens.length > 0) {
      toast.error(`Correo inválido en "Para": ${pendingToParsed.invalidTokens[0]}`);
      return;
    }
    if (pendingCcParsed.invalidTokens.length > 0) {
      toast.error(`Correo inválido en "CC": ${pendingCcParsed.invalidTokens[0]}`);
      return;
    }
    if (pendingBccParsed.invalidTokens.length > 0) {
      toast.error(`Correo inválido en "CCO": ${pendingBccParsed.invalidTokens[0]}`);
      return;
    }

    const finalTo = mergeRecipientEmail(to, pendingTo);
    const finalCc = mergeRecipientEmail(cc, pendingCc);
    const finalBcc = mergeRecipientEmail(bcc, pendingBcc);

    if (!finalTo) {
      toast.error('Ingresa al menos un correo destinatario en "Para".');
      return;
    }
    if (!subject.trim()) {
      toast.error('El asunto del correo es obligatorio.');
      return;
    }

    const chosenOptions = (attachmentOptions || []).filter((opt) => selectedIds[opt.id]);
    if (chosenOptions.length + extraFiles.length > maxFiles) {
      toast.error(`Máximo ${maxFiles} archivos adjuntos por correo.`);
      return;
    }

    setSending(true);
    try {
      const generatedFiles = await Promise.all(
        chosenOptions.map(async (opt) => {
          const file = await opt.generator();
          if (!file || !file.contentBase64) {
            throw new Error(`No se pudo generar el archivo adjunto: ${opt.label}`);
          }
          return file;
        })
      );

      const allAttachments = [...generatedFiles, ...extraFiles];
      const totalBytes = allAttachments.reduce((acc, f) => acc + Number(f.size || 0), 0) + inlineImageBytes;
      if (totalBytes > maxTotalBytes) {
        toast.error(`El tamaño total de los adjuntos e imágenes supera el límite de ${(maxTotalBytes / (1024 * 1024)).toFixed(0)} MB.`);
        return;
      }

      const wrappedHtml = wrapEmailHtmlDocument(bodyHtml);
      const plainText = htmlToPlainText(bodyHtml);

      const res = await emailApiFetch(`${API_BASE_URL}/api/email/send`, {
        method: 'POST',
        includeJson: true,
        body: JSON.stringify({
          to: finalTo,
          cc: finalCc || undefined,
          bcc: finalBcc || undefined,
          subject: subject.trim(),
          text: plainText,
          html: wrappedHtml || undefined,
          entityType,
          entityId: entityId ? String(entityId) : null,
          attachments: allAttachments,
          saveToSent
        })
      });
      const data = await safeReadJson(res, 'No se pudo enviar el correo.');
      if (!res.ok || !data.success) {
        if (data.code === 'EMAIL_NOT_CONFIGURED') {
          setShowConfigModal(true);
        }
        toast.error(data.error || 'No se pudo enviar el correo.');
        return;
      }

      const extraNote = data.savedToSent ? ' (guardado en Enviados)' : '';
      toast.success(`Correo enviado con ${data.attachmentsCount || 0} adjunto(s)${extraNote}.`);
      onClose?.();
    } catch (err) {
      toast.error(err?.message || 'Error al generar adjuntos o enviar el correo.');
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      {createPortal(
        <div
          className="modal-overlay"
          onClick={() => { if (!sending) onClose?.(); }}
          style={{ zIndex: 1300 }}
        >
          <div
            className="modal-content modal-shell-flex"
            role="dialog"
            aria-modal="true"
            aria-labelledby="send-doc-email-title"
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
            {/* Header */}
            <div
              className="modal-shell-header"
              style={{
                padding: '1rem 1.35rem',
                borderBottom: '1px solid var(--color-border)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.75rem'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', minWidth: 0 }}>
                <div
                  style={{
                    width: '40px',
                    height: '40px',
                    borderRadius: 'var(--radius)',
                    backgroundColor: 'var(--color-primary)',
                    color: 'var(--color-on-primary, #fff)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0
                  }}
                >
                  <Mail size={20} />
                </div>
                <div style={{ minWidth: 0 }}>
                  <h2 id="send-doc-email-title" style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>
                    {title}
                  </h2>
                  <p style={{ margin: 0, fontSize: '0.76rem', color: 'var(--color-text-light)' }}>
                    {config?.isConfigured
                      ? `Remitente: ${config.display_name ? `${config.display_name} <${config.email}>` : config.email}`
                      : 'Envío directo vía SMTP con archivos adjuntos'}
                  </p>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setShowConfigModal(true)}
                  title="Configurar correo IMAP/SMTP"
                  aria-label="Configurar correo IMAP/SMTP"
                  style={{ padding: '0.4rem', minWidth: '36px', minHeight: '36px' }}
                >
                  <SettingsIcon size={16} />
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={onClose}
                  disabled={sending}
                  aria-label="Cerrar ventana"
                  style={{ padding: '0.4rem', minWidth: '36px', minHeight: '36px' }}
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <form onSubmit={handleSend} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
              <div className="modal-scroll-body" style={{ padding: '1.1rem 1.35rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
                {!isOnline && (
                  <div style={{ padding: '0.7rem 0.9rem', borderRadius: 'var(--radius)', backgroundColor: 'var(--color-warning-bg)', border: '1px solid var(--color-warning)', fontSize: '0.82rem', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <WifiOff size={16} style={{ flexShrink: 0 }} />
                    <span>Sin conexión a internet. El envío de correos SMTP requiere conexión activa.</span>
                  </div>
                )}

                {loadingConfig ? (
                  <div style={{ padding: '1rem', textAlign: 'center', color: 'var(--color-text-light)', fontSize: '0.85rem' }}>
                    <RefreshCw size={18} className="spin" /> Verificando cuenta IMAP/SMTP...
                  </div>
                ) : !config?.isConfigured ? (
                  <div
                    style={{
                      padding: '0.95rem 1rem',
                      borderRadius: 'var(--radius)',
                      backgroundColor: 'var(--color-surface)',
                      border: '1px dashed var(--color-primary)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '0.75rem'
                    }}
                  >
                    <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', minWidth: 0 }}>
                      <AlertCircle size={18} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                      <div style={{ fontSize: '0.83rem' }}>
                        <strong>Aún no has configurado tu correo IMAP/SMTP.</strong>
                        <div style={{ color: 'var(--color-text-light)', fontSize: '0.76rem' }}>
                          Configúralo una vez para enviar cortes y movimientos en un clic.
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => setShowConfigModal(true)}
                      style={{ fontSize: '0.8rem', padding: '0.45rem 0.85rem' }}
                    >
                      <SettingsIcon size={15} /> Configurar Correo
                    </button>
                  </div>
                ) : (
                  <div style={{ fontSize: '0.76rem', color: 'var(--color-success)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                    <CheckCircle2 size={14} /> Cuenta lista: <strong>{config.email}</strong> ({config.smtp_host}:{config.smtp_port})
                  </div>
                )}

                <EmailRecipientsInput
                  id="send-doc-to"
                  label="Para (uno o varios destinatarios)"
                  required
                  value={to}
                  onChange={setTo}
                  onPendingChange={setPendingTo}
                  contacts={contacts}
                  disabled={sending}
                  placeholder="cliente@empresa.com, facturacion@empresa.com..."
                />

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

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: '0.75rem' }}>
                  <EmailRecipientsInput
                    id="send-doc-cc"
                    label="CC (Con Copia a varios)"
                    value={cc}
                    onChange={setCc}
                    onPendingChange={setPendingCc}
                    contacts={contacts}
                    disabled={sending}
                    placeholder="copia1@empresa.com, copia2@empresa.com..."
                  />
                  <EmailRecipientsInput
                    id="send-doc-bcc"
                    label="CCO (Copia Oculta)"
                    value={bcc}
                    onChange={setBcc}
                    onPendingChange={setPendingBcc}
                    contacts={contacts}
                    disabled={sending}
                    placeholder="respaldo@empresa.com..."
                  />
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" htmlFor="send-doc-subject">Asunto *</label>
                  <input
                    id="send-doc-subject"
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
                    onFilesAdded={handleAddExtraFiles}
                    documentTableHtml={documentTableHtml}
                    minHeight={185}
                  />
                </div>

                {/* Archivos del sistema para adjuntar */}
                {attachmentOptions.length > 0 && (
                  <div style={{ padding: '0.85rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
                    <div style={{ fontWeight: 700, fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.55rem' }}>
                      <Paperclip size={15} /> Archivos a generar y adjuntar
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', gap: '0.5rem' }}>
                      {attachmentOptions.map((opt) => (
                        <label
                          key={opt.id}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: '0.5rem',
                            padding: '0.55rem 0.65rem',
                            borderRadius: 'var(--radius)',
                            border: `1px solid ${selectedIds[opt.id] ? 'var(--color-primary)' : 'var(--color-border)'}`,
                            backgroundColor: 'var(--color-card)',
                            cursor: 'pointer',
                            fontSize: '0.8rem'
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(selectedIds[opt.id])}
                            onChange={() => toggleAttachment(opt.id)}
                            style={{ marginTop: '2px' }}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 600 }}>{opt.label}</div>
                            {opt.description && (
                              <div style={{ fontSize: '0.72rem', color: 'var(--color-text-light)' }}>{opt.description}</div>
                            )}
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {/* Adjuntos adicionales con arrastrar/soltar y cuota */}
                <EmailAttachmentsBox
                  files={extraFiles}
                  onAddFiles={handleAddExtraFiles}
                  onRemoveFile={removeExtraFile}
                  reservedCount={selectedGeneratedCount}
                  inlineImageBytes={inlineImageBytes}
                  maxFiles={maxFiles}
                  maxTotalBytes={maxTotalBytes}
                  label="Adjuntar archivos adicionales (arrastra, pega o selecciona)"
                />

                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.78rem', cursor: 'pointer', alignSelf: 'flex-start' }}>
                  <input
                    type="checkbox"
                    checked={saveToSent}
                    onChange={(e) => setSaveToSent(e.target.checked)}
                  />
                  Guardar copia en Enviados (IMAP)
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
                  {documentTableHtml && (
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={async () => {
                        const cp = await copyRichTableToClipboard({ html: documentTableHtml });
                        if (cp.ok) toast.success('Tabla copiada al portapapeles (lista para pegar en Excel o en el mensaje).');
                        else toast.error(cp.error);
                      }}
                      disabled={sending}
                      style={{ marginRight: 'auto' }}
                    >
                      Copiar Tabla (Excel)
                    </button>
                  )}
                  <button type="button" className="btn btn-outline" onClick={onClose} disabled={sending}>
                    Cancelar
                  </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={sending || !isOnline || !config?.isConfigured}
                >
                  {sending ? <RefreshCw size={16} className="spin" /> : <Send size={16} />}
                  {sending ? 'Generando y enviando...' : 'Enviar Correo'}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      <EmailConfigModal
        isOpen={showConfigModal}
        onClose={() => setShowConfigModal(false)}
        onSaved={(newCfg) => {
          setConfig(newCfg);
          if (newCfg?.isConfigured) {
            if (!to && (defaultTo || newCfg.default_to)) setTo(defaultTo || newCfg.default_to);
            if (!cc && newCfg.default_cc) setCc(newCfg.default_cc);
            if (newCfg.signature && !htmlToPlainText(bodyHtml).includes(newCfg.signature)) {
              const appended = `${bodyHtml}<p style="margin: 12px 0 0 0; color: #475569;">--<br>${newCfg.signature.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n?|\n/g, '<br>')}</p>`;
              setInitialHtml(appended);
              setBodyHtml(appended);
              setEditorResetKey((k) => k + 1);
            }
          }
        }}
      />
    </>
  );
};

export default SendDocumentEmailModal;
