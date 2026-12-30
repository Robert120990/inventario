import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Send, X, Paperclip, AlertCircle, CheckCircle2,
  Settings as SettingsIcon, RefreshCw, WifiOff,
  Maximize2, Minimize2, User, UploadCloud, Sparkles, Wand2
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import { confirmAction } from '../Common/ConfirmDialog';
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
  copyRichTableToClipboard,
  escapeHtml
} from '../../utils/emailHtmlUtils';
import {
  resolveDocumentEmailDefaults,
  extractUnresolvedTemplateVariables,
  mergeRecipientEmail,
  splitRecipientTokens,
  emailApiFetch,
  safeReadJson,
  sortContactsByPriority
} from '../../utils/emailSettingsUtils';
import { notifyEmailSendFailed } from '../../utils/emailPushNotifications';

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
  const {
    currentUser = null,
    isAdmin = false,
    users = [],
    fetchNotifications,
    canView,
    canCreate,
    canEdit,
    onDemandStatus,
    ensureOnlineForSensitiveAction
  } = useInventory();
  const allowManageEmailConfig = Boolean(
    isAdmin
    || (typeof canCreate === 'function' && canCreate('email'))
    || (typeof canEdit === 'function' && canEdit('email'))
  );
  const hasDirectEmailAccess = Boolean(
    isAdmin
    || (typeof canView === 'function' && canView('email'))
    || (typeof canCreate === 'function' && canCreate('email'))
  );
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
  const [isExpanded, setIsExpanded] = useState(false);
  const [showCcField, setShowCcField] = useState(false);
  const [showBccField, setShowBccField] = useState(false);
  const [showQuickContacts, setShowQuickContacts] = useState(false);
  const [subjectFocused, setSubjectFocused] = useState(false);
  const [isModalDragging, setIsModalDragging] = useState(false);
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiTone, setAiTone] = useState('ejecutivo');
  const [aiLoading, setAiLoading] = useState(false);
  const attachBoxRef = useRef(null);
  const backdropMouseDownRef = useRef(false);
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

  const isOnline = (typeof navigator === 'undefined' ? true : navigator.onLine)
    && onDemandStatus?.isOnline !== false
    && onDemandStatus?.isPageAccessible !== false;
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
      setIsExpanded(false);
      setIsModalDragging(false);
      setShowAiPanel(false);
      setAiPrompt('');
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
      const latestSnap = latestInitPropsRef.current;
      const resolved = resolveDocumentEmailDefaults({
        entityType: latestSnap.entityType,
        config: cfg,
        defaultToOverride: latestSnap.defaultTo,
        fallbackSubject: latestSnap.defaultSubject,
        fallbackBody: latestSnap.defaultBody,
        variables: latestSnap.templateVariables,
        attachmentOptions: latestSnap.attachmentOptions
      });
      setTo(resolved.to);
      setCc(resolved.cc);
      setBcc(resolved.bcc);
      setShowCcField(Boolean(String(resolved.cc || '').trim()));
      setShowBccField(Boolean(String(resolved.bcc || '').trim()));
      setSubject(resolved.subject);
      setSaveToSent(resolved.saveToSent);
      setSelectedIds(resolved.selectedIds);
      const htmlWithTable = resolved.autoIncludeTable && latestSnap.documentTableHtml
        ? `${resolved.bodyHtml}${latestSnap.documentTableHtml}`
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
      if (e.key !== 'Escape' || sending) return;
      if (typeof document !== 'undefined' && document.querySelector('[data-email-preview-modal="true"], [data-email-config-modal="true"]')) {
        return;
      }
      if (isModalDragging) {
        setIsModalDragging(false);
      } else if (isExpanded) {
        setIsExpanded(false);
      } else {
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, showConfigModal, sending, isModalDragging, isExpanded, onClose]);

  // Limpiar siempre el overlay de arrastre cuando finaliza/cancela/suelta un archivo en cualquier punto
  useEffect(() => {
    if (!isModalDragging) return undefined;
    const clearDrag = () => setIsModalDragging(false);
    const handleWindowDragLeave = (e) => {
      if (
        !e.relatedTarget ||
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight
      ) {
        setIsModalDragging(false);
      }
    };
    window.addEventListener('drop', clearDrag, true);
    window.addEventListener('dragend', clearDrag, true);
    window.addEventListener('blur', clearDrag);
    window.addEventListener('dragleave', handleWindowDragLeave, true);
    return () => {
      window.removeEventListener('drop', clearDrag, true);
      window.removeEventListener('dragend', clearDrag, true);
      window.removeEventListener('blur', clearDrag);
      window.removeEventListener('dragleave', handleWindowDragLeave, true);
    };
  }, [isModalDragging]);

  const selectedGeneratedCount = useMemo(
    () => (attachmentOptions || []).filter((opt) => selectedIds[opt.id]).length,
    [attachmentOptions, selectedIds]
  );

  const inlineImageBytes = useMemo(() => estimateInlineDataImagesBytes(bodyHtml), [bodyHtml]);

  const handleAddExtraFiles = useCallback(async (fileList) => {
    setIsModalDragging(false);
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

  const handleAiAssist = async (mode) => {
    if (aiLoading || sending) return;
    if (mode === 'draft' && !aiPrompt.trim() && !subject.trim()) {
      toast.error('Describe brevemente qué mensaje deseas redactar en el Copiloto IA.');
      return;
    }
    if (mode === 'improve' && !htmlToPlainText(bodyHtml).trim() && !aiPrompt.trim()) {
      toast.error('Escribe un borrador primero para mejorarlo con IA.');
      return;
    }
    setAiLoading(true);
    try {
      const effTo = mergeRecipientEmail(to, pendingTo) || to;
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/ai/assist`, {
        method: 'POST',
        includeJson: true,
        body: JSON.stringify({
          mode,
          prompt: aiPrompt,
          tone: aiTone,
          subject,
          body: bodyHtml,
          to: effTo
        })
      });
      const data = await safeReadJson(res, 'No se pudo conectar con el Copiloto IA.');
      if (!res.ok || !data.success) {
        toast.error(data.error || 'No se pudo procesar la asistencia de IA.');
        return;
      }
      if (data.subject) setSubject(data.subject);
      if (data.bodyHtml) {
        const sigHtml = config?.signature_html
          || (config?.signature
            ? `<p style="margin: 12px 0 0 0; color: #475569;">--<br>${escapeHtml(config.signature).replace(/\r\n?|\n/g, '<br>')}</p>`
            : '');
        const sigPlain = htmlToPlainText(sigHtml).trim();
        const aiPlain = htmlToPlainText(data.bodyHtml).trim();
        const nextHtml = sigHtml && (!sigPlain || !aiPlain.includes(sigPlain.slice(0, 30)))
          ? `${data.bodyHtml}<div style="margin-top: 12px;">${sigHtml}</div>`
          : data.bodyHtml;
        setInitialHtml(nextHtml);
        setBodyHtml(nextHtml);
        setEditorResetKey((k) => k + 1);
      }
      toast.success(mode === 'draft' ? 'Mensaje redactado con Copiloto IA.' : 'Mensaje mejorado con Copiloto IA.');
    } catch {
      toast.error('Error de conexión al consultar el Copiloto IA.');
    } finally {
      setAiLoading(false);
    }
  };

  const handleSend = async (e) => {
    e?.preventDefault?.();
    if (sending) return;
    const onlineGuard = typeof ensureOnlineForSensitiveAction === 'function'
      ? ensureOnlineForSensitiveAction('enviar documento por correo')
      : { allowed: true };
    if (!isOnline || !onlineGuard.allowed) {
      const offlineMsg = onlineGuard.message || 'Necesitas conexión activa con el servidor para enviar correos SMTP.';
      toast.error(offlineMsg);
      notifyEmailSendFailed({
        to: mergeRecipientEmail(to, pendingTo) || to,
        subject: subject.trim(),
        error: offlineMsg,
        userId: currentUser?.id,
        email: config?.email,
        enabled: config?.preferences?.pushNotifyFailed !== false,
        playSound: config?.preferences?.pushSoundEnabled !== false
      });
      return;
    }
    if (!config?.isConfigured) {
      if (allowManageEmailConfig) {
        toast.error('Configura primero tu cuenta de correo IMAP/SMTP.');
        setShowConfigModal(true);
      } else {
        toast.error('Tu rol no tiene permiso para configurar correo IMAP/SMTP; solicita acceso al módulo Correo.');
      }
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
    if (!hasDirectEmailAccess && chosenOptions.length + extraFiles.length === 0) {
      toast.error('Debes adjuntar al menos un documento del módulo para enviar este correo.');
      return;
    }
    if (chosenOptions.length + extraFiles.length > maxFiles) {
      toast.error(`Máximo ${maxFiles} archivos adjuntos por correo.`);
      return;
    }

    const plainPreview = htmlToPlainText(bodyHtml);
    const unresolvedTokens = Array.from(new Set([
      ...extractUnresolvedTemplateVariables(subject),
      ...extractUnresolvedTemplateVariables(plainPreview)
    ]));
    if (unresolvedTokens.length > 0) {
      const proceed = await confirmAction({
        title: 'Variables de plantilla sin completar',
        message: `El correo todavía contiene marcadores sin reemplazar (${unresolvedTokens.map((k) => `{{${k}}}`).join(', ')}). ¿Deseas enviarlo así de todos modos?`,
        confirmLabel: 'Enviar así',
        cancelLabel: 'Revisar mensaje',
        variant: 'warning'
      });
      if (!proceed) return;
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
        if (data.code === 'EMAIL_NOT_CONFIGURED' && allowManageEmailConfig) {
          setShowConfigModal(true);
        }
        const errMsg = data.error || 'No se pudo enviar el correo.';
        toast.error(errMsg);
        notifyEmailSendFailed({
          to: finalTo,
          subject: subject.trim(),
          error: errMsg,
          userId: currentUser?.id,
          email: config?.email,
          historyId: data.historyId || '',
          enabled: config?.preferences?.pushNotifyFailed !== false,
          playSound: config?.preferences?.pushSoundEnabled !== false
        });
        fetchNotifications?.();
        return;
      }

      const extraNote = data.savedToSent ? ' (guardado en Enviados)' : '';
      toast.success(`Correo enviado con ${data.attachmentsCount || 0} adjunto(s)${extraNote}.`);
      onClose?.();
    } catch (err) {
      const errMsg = err?.message || 'Error al generar adjuntos o enviar el correo.';
      toast.error(errMsg);
      notifyEmailSendFailed({
        to: finalTo,
        subject: subject.trim(),
        error: errMsg,
        userId: currentUser?.id,
        email: config?.email,
        enabled: config?.preferences?.pushNotifyFailed !== false,
        playSound: config?.preferences?.pushSoundEnabled !== false
      });
    } finally {
      setSending(false);
    }
  };

  const senderLabel = config?.isConfigured
    ? (config.display_name ? `${config.display_name} <${config.email}>` : config.email)
    : title;

  const handleModalDragOver = (e) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      if (!isModalDragging) setIsModalDragging(true);
    }
  };

  const handleModalDragLeave = (e) => {
    if (e.currentTarget && !e.currentTarget.contains(e.relatedTarget)) {
      setIsModalDragging(false);
    }
  };

  const handleModalDrop = (e) => {
    const dropped = Array.from(e.dataTransfer?.files || []);
    setIsModalDragging(false);
    if (dropped.length === 0) return;
    e.preventDefault();
    handleAddExtraFiles(dropped);
  };

  const ccCount = splitRecipientTokens(cc).validEmails.length;
  const bccCount = splitRecipientTokens(bcc).validEmails.length;

  return (
    <>
      {createPortal(
        <div
          className="modal-overlay"
          onMouseDown={(e) => { backdropMouseDownRef.current = e.target === e.currentTarget; }}
          onClick={(e) => {
            if (backdropMouseDownRef.current && e.target === e.currentTarget && !sending) {
              onClose?.();
            }
            backdropMouseDownRef.current = false;
          }}
          style={{ zIndex: 1300 }}
        >
          <div
            className={`modal-content modal-shell-flex email-compose-modal${isExpanded ? ' is-expanded' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="send-doc-email-title"
            onClick={(e) => e.stopPropagation()}
            onDragOver={handleModalDragOver}
            onDragLeave={handleModalDragLeave}
            onDrop={handleModalDrop}
            onDropCapture={() => setIsModalDragging(false)}
            onDragEndCapture={() => setIsModalDragging(false)}
            onPointerDownCapture={() => { if (isModalDragging) setIsModalDragging(false); }}
          >
            {isModalDragging && (
              <div className="email-compose-drag-overlay">
                <UploadCloud size={38} />
                <span>Suelta aquí archivos adicionales para adjuntarlos</span>
              </div>
            )}

            {/* Header de acento estilo Constructia */}
            <div className="email-compose-accent-header">
              <div className="email-compose-header-left">
                <button
                  type="button"
                  className="email-compose-header-btn email-compose-expand-btn"
                  onClick={() => setIsExpanded((prev) => !prev)}
                  title={isExpanded ? 'Restaurar tamaño' : 'Ampliar ventana'}
                  aria-label={isExpanded ? 'Restaurar tamaño' : 'Ampliar ventana'}
                >
                  {isExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                </button>
                <div className="email-compose-sender-pill" title={`${title} · ${senderLabel}`}>
                  <User size={15} style={{ flexShrink: 0 }} />
                  <span id="send-doc-email-title">{title} · {senderLabel}</span>
                </div>
              </div>

              <div className="email-compose-header-actions">
                <button
                  type="button"
                  className="email-compose-header-btn"
                  onClick={() => setShowAiPanel((prev) => !prev)}
                  disabled={sending}
                  title="Copiloto IA para redactar o mejorar el mensaje"
                  aria-label="Abrir Copiloto IA"
                  style={showAiPanel ? { backgroundColor: 'rgba(255, 255, 255, 0.28)' } : undefined}
                >
                  <Sparkles size={15} />
                  <span className="email-action-label-sm">Copiloto IA</span>
                </button>
                <button
                  type="button"
                  className="email-compose-header-btn is-send"
                  onClick={handleSend}
                  disabled={sending || !isOnline || !config?.isConfigured}
                  title="Enviar documento por correo (Ctrl+Enter)"
                >
                  {sending ? <RefreshCw size={15} className="spin" /> : <Send size={15} />}
                  <span className="email-action-label-sm">{sending ? 'Enviando...' : 'Enviar'}</span>
                </button>
                {allowManageEmailConfig && (
                  <button
                    type="button"
                    className="email-compose-header-btn"
                    onClick={() => setShowConfigModal(true)}
                    title="Configurar correo IMAP/SMTP"
                    aria-label="Configurar correo IMAP/SMTP"
                  >
                    <SettingsIcon size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="email-compose-header-btn"
                  onClick={onClose}
                  disabled={sending}
                  aria-label="Cerrar ventana"
                >
                  <X size={17} />
                </button>
              </div>
            </div>

            <form onSubmit={handleSend} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
              <div className="modal-scroll-body" style={{ padding: 0, display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                {(!isOnline || loadingConfig || !config?.isConfigured) && (
                  <div style={{ padding: '0.65rem 1.25rem 0 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {!isOnline && (
                      <div style={{ padding: '0.65rem 0.85rem', borderRadius: 'var(--radius)', backgroundColor: 'var(--color-warning-bg)', border: '1px solid var(--color-warning)', fontSize: '0.8rem', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                        <WifiOff size={15} style={{ flexShrink: 0 }} />
                        <span>Sin conexión a internet. El envío de correos SMTP requiere conexión activa.</span>
                      </div>
                    )}

                    {loadingConfig ? (
                      <div style={{ padding: '0.65rem', textAlign: 'center', color: 'var(--color-text-light)', fontSize: '0.82rem' }}>
                        <RefreshCw size={16} className="spin" /> Verificando cuenta IMAP/SMTP...
                      </div>
                    ) : !config?.isConfigured ? (
                      <div
                        style={{
                          padding: '0.8rem 0.95rem',
                          borderRadius: 'var(--radius)',
                          backgroundColor: 'var(--color-surface)',
                          border: '1px dashed var(--color-primary)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: '0.65rem'
                        }}
                      >
                        <div style={{ display: 'flex', gap: '0.55rem', alignItems: 'center', minWidth: 0 }}>
                          <AlertCircle size={17} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                          <div style={{ fontSize: '0.81rem' }}>
                            <strong>Aún no has configurado tu correo IMAP/SMTP.</strong>
                            <div style={{ color: 'var(--color-text-light)', fontSize: '0.74rem' }}>
                              {allowManageEmailConfig
                                ? 'Configúralo una vez para enviar cortes y movimientos en un clic.'
                                : 'Tu rol no tiene permiso para configurar correo IMAP/SMTP; solicita acceso al módulo Correo.'}
                            </div>
                          </div>
                        </div>
                        {allowManageEmailConfig && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => setShowConfigModal(true)}
                            style={{ fontSize: '0.78rem', padding: '0.4rem 0.8rem' }}
                          >
                            <SettingsIcon size={14} /> Configurar Correo
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                )}

                <div className="email-compose-fields-wrap">
                  {config?.isConfigured && (
                    <div style={{ fontSize: '0.72rem', color: 'var(--color-success)', display: 'flex', alignItems: 'center', gap: '0.3rem', padding: '0.1rem 0 0.2rem 0' }}>
                      <CheckCircle2 size={13} /> Cuenta lista: <strong>{config.email}</strong> ({config.smtp_host}:{config.smtp_port})
                    </div>
                  )}

                  <EmailRecipientsInput
                    id="send-doc-to"
                    label="Para"
                    required
                    variant="underline"
                    value={to}
                    onChange={setTo}
                    onPendingChange={setPendingTo}
                    contacts={contacts}
                    disabled={sending}
                    placeholder="Agregar destinatario..."
                    rightAccessory={(
                      <div className="email-compose-cc-triggers">
                        {contacts.length > 0 && (
                          <button
                            type="button"
                            className={`email-compose-mini-toggle${showQuickContacts ? ' is-active' : ''}`}
                            onClick={() => setShowQuickContacts((prev) => !prev)}
                            title="Mostrar contactos rápidos"
                          >
                            Rápidos
                          </button>
                        )}
                        <button
                          type="button"
                          className={`email-compose-mini-toggle${showCcField || ccCount > 0 ? ' is-active' : ''}`}
                          onClick={() => setShowCcField((prev) => !prev)}
                        >
                          CC{ccCount > 0 ? ` (${ccCount})` : ''}
                        </button>
                        <button
                          type="button"
                          className={`email-compose-mini-toggle${showBccField || bccCount > 0 ? ' is-active' : ''}`}
                          onClick={() => setShowBccField((prev) => !prev)}
                        >
                          CCO{bccCount > 0 ? ` (${bccCount})` : ''}
                        </button>
                      </div>
                    )}
                  />

                  {showQuickContacts && contacts.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center', fontSize: '0.73rem', padding: '0.45rem 0', borderBottom: '1px solid var(--color-border)' }}>
                      <span style={{ color: 'var(--color-text-light)', fontWeight: 600 }}>Agregar a:</span>
                      <select
                        aria-label="Campo destino del contacto"
                        className="form-select"
                        value={contactTarget}
                        onChange={(e) => setContactTarget(e.target.value)}
                        style={{ width: 'auto', minHeight: '26px', padding: '0.1rem 0.4rem', fontSize: '0.73rem', marginBottom: 0 }}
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
                            if (contactTarget === 'cc') {
                              setShowCcField(true);
                              setCc((prev) => mergeRecipientEmail(prev, c.email));
                            } else if (contactTarget === 'bcc') {
                              setShowBccField(true);
                              setBcc((prev) => mergeRecipientEmail(prev, c.email));
                            } else {
                              setTo((prev) => mergeRecipientEmail(prev, c.email));
                            }
                          }}
                          title={c.email}
                          style={{ padding: '0.12rem 0.48rem', fontSize: '0.71rem', minHeight: '24px' }}
                        >
                          + {c.name || c.email}
                        </button>
                      ))}
                    </div>
                  )}

                  {showCcField && (
                    <EmailRecipientsInput
                      id="send-doc-cc"
                      label="CC"
                      variant="underline"
                      value={cc}
                      onChange={setCc}
                      onPendingChange={setPendingCc}
                      contacts={contacts}
                      disabled={sending}
                      placeholder="Agregar destinatario en copia..."
                    />
                  )}

                  {showBccField && (
                    <EmailRecipientsInput
                      id="send-doc-bcc"
                      label="CCO"
                      variant="underline"
                      value={bcc}
                      onChange={setBcc}
                      onPendingChange={setPendingBcc}
                      contacts={contacts}
                      disabled={sending}
                      placeholder="Agregar copia oculta..."
                    />
                  )}

                  <div className={`email-underline-row${subjectFocused ? ' is-focused' : ''}`} style={{ borderBottom: 'none' }}>
                    <div className="email-underline-row-head">
                      <label className="email-underline-label" htmlFor="send-doc-subject">Asunto *</label>
                    </div>
                    <input
                      id="send-doc-subject"
                      type="text"
                      className="email-underline-subject-input"
                      value={subject}
                      placeholder="Asunto del correo..."
                      onFocus={() => setSubjectFocused(true)}
                      onBlur={() => setSubjectFocused(false)}
                      onChange={(e) => setSubject(e.target.value)}
                      required
                    />
                  </div>
                </div>

                {/* Panel Copiloto IA */}
                {showAiPanel && (
                  <div
                    style={{
                      margin: '0 1.25rem 0.5rem 1.25rem',
                      padding: '0.65rem 0.8rem',
                      borderRadius: 'var(--radius)',
                      border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.35)',
                      backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.45rem',
                      flexShrink: 0
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center' }}>
                      <input
                        type="text"
                        className="form-input"
                        value={aiPrompt}
                        onChange={(e) => setAiPrompt(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAiAssist('draft');
                          }
                        }}
                        placeholder="Ej: Redactar correo ejecutivo adjuntando el reporte para aprobación..."
                        disabled={aiLoading || sending}
                        style={{ flex: '1 1 200px', minWidth: 0, marginBottom: 0, fontSize: '0.79rem', minHeight: '32px' }}
                      />
                      <select
                        aria-label="Tono de redacción IA"
                        className="form-select"
                        value={aiTone}
                        onChange={(e) => setAiTone(e.target.value)}
                        disabled={aiLoading || sending}
                        style={{ width: 'auto', minHeight: '32px', fontSize: '0.76rem', marginBottom: 0, padding: '0.2rem 0.6rem' }}
                      >
                        <option value="ejecutivo">Tono ejecutivo</option>
                        <option value="formal">Tono formal</option>
                        <option value="cordial">Tono cordial</option>
                        <option value="breve">Tono breve</option>
                      </select>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => handleAiAssist('draft')}
                        disabled={aiLoading || sending}
                        style={{ fontSize: '0.75rem', padding: '0.28rem 0.68rem', minHeight: '30px' }}
                      >
                        {aiLoading ? <RefreshCw size={13} className="spin" /> : <Sparkles size={13} />}
                        {aiLoading ? 'Generando...' : 'Redactar con IA'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline"
                        onClick={() => handleAiAssist('improve')}
                        disabled={aiLoading || sending}
                        style={{ fontSize: '0.75rem', padding: '0.28rem 0.68rem', minHeight: '30px' }}
                      >
                        <Wand2 size={13} /> Mejorar borrador actual
                      </button>
                    </div>
                  </div>
                )}

                {/* Archivos del sistema para adjuntar */}
                {attachmentOptions.length > 0 && (
                  <div className="email-doc-formats-card" style={{ margin: '0 1.25rem 0.5rem 1.25rem', padding: '0.65rem 0.8rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)', flexShrink: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: '0.78rem', display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.45rem' }}>
                      <Paperclip size={14} style={{ color: 'var(--color-primary)' }} /> Formatos a generar y adjuntar ({selectedGeneratedCount})
                    </div>
                    <div className="email-doc-formats-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 190px), 1fr))', gap: '0.45rem' }}>
                      {attachmentOptions.map((opt) => (
                        <label
                          key={opt.id}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: '0.45rem',
                            padding: '0.45rem 0.6rem',
                            borderRadius: 'var(--radius)',
                            border: `1px solid ${selectedIds[opt.id] ? 'var(--color-primary)' : 'var(--color-border)'}`,
                            backgroundColor: selectedIds[opt.id] ? 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)' : 'var(--color-card)',
                            cursor: 'pointer',
                            fontSize: '0.78rem'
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
                              <div style={{ fontSize: '0.7rem', color: 'var(--color-text-light)' }}>{opt.description}</div>
                            )}
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                <div className="email-compose-editor-slot" style={{ flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: isExpanded ? '280px' : '195px' }}>
                  <RichEmailEditor
                    variant="minimal"
                    initialHtml={initialHtml}
                    resetKey={editorResetKey}
                    onChange={setBodyHtml}
                    onFilesAdded={handleAddExtraFiles}
                    onShortcutSend={handleSend}
                    documentTableHtml={documentTableHtml}
                    minHeight={isExpanded ? 260 : 185}
                  />
                </div>

                {/* Adjuntos adicionales dentro del flujo desplazable para no bloquear el cuerpo en móvil */}
                <EmailAttachmentsBox
                  ref={attachBoxRef}
                  compact
                  files={extraFiles}
                  onAddFiles={handleAddExtraFiles}
                  onRemoveFile={removeExtraFile}
                  reservedCount={selectedGeneratedCount}
                  inlineImageBytes={inlineImageBytes}
                  maxFiles={maxFiles}
                  maxTotalBytes={maxTotalBytes}
                />
              </div>

              <div className="email-compose-bottom-bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'nowrap', minWidth: 0 }}>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={sending || !isOnline || !config?.isConfigured}
                    style={{ padding: '0.45rem 1.05rem', fontSize: '0.84rem' }}
                  >
                    {sending ? <RefreshCw size={15} className="spin" /> : <Send size={15} />}
                    {sending ? 'Enviando...' : (<>Enviar<span className="email-hide-mobile"> Correo</span></>)}
                  </button>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: 'var(--color-text-light)', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                    <input
                      type="checkbox"
                      checked={saveToSent}
                      onChange={(e) => setSaveToSent(e.target.checked)}
                    />
                    <span><span className="email-hide-mobile">Guardar en </span>Enviados</span>
                  </label>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexShrink: 0 }}>
                  {documentTableHtml && (
                    <button
                      type="button"
                      className="btn btn-outline email-hide-mobile"
                      onClick={async () => {
                        const cp = await copyRichTableToClipboard({ html: documentTableHtml });
                        if (cp.ok) toast.success('Tabla copiada al portapapeles (lista para pegar en Excel o en el mensaje).');
                        else toast.error(cp.error);
                      }}
                      disabled={sending}
                      style={{ fontSize: '0.76rem', padding: '0.36rem 0.65rem' }}
                    >
                      Copiar Tabla
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-outline email-hide-mobile"
                    onClick={onClose}
                    disabled={sending}
                    style={{ fontSize: '0.78rem', padding: '0.36rem 0.7rem' }}
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => attachBoxRef.current?.openPicker?.()}
                    disabled={sending}
                    title="Adjuntar archivos adicionales"
                    aria-label="Adjuntar archivos adicionales"
                    style={{
                      fontSize: '0.78rem',
                      padding: '0.36rem 0.68rem',
                      color: extraFiles.length > 0 ? 'var(--color-primary)' : undefined,
                      borderColor: extraFiles.length > 0 ? 'var(--color-primary)' : undefined
                    }}
                  >
                    <Paperclip size={16} />
                    {extraFiles.length > 0 && <span>{extraFiles.length}</span>}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      <EmailConfigModal
        isOpen={allowManageEmailConfig && showConfigModal}
        onClose={() => setShowConfigModal(false)}
        onSaved={(newCfg) => {
          const mergedCfg = { ...(config || {}), ...(newCfg || {}) };
          setConfig((prev) => ({ ...(prev || {}), ...(newCfg || {}) }));
          if (mergedCfg?.isConfigured) {
            if (!to && (defaultTo || mergedCfg.default_to)) setTo(defaultTo || mergedCfg.default_to);
            if (!cc && mergedCfg.default_cc) setCc(mergedCfg.default_cc);
            const sigHtml = mergedCfg.signature_html
              || (mergedCfg.signature
                ? `<p style="margin: 12px 0 0 0; color: #475569;">--<br>${escapeHtml(mergedCfg.signature).replace(/\r\n?|\n/g, '<br>')}</p>`
                : '');
            const sigPlain = htmlToPlainText(sigHtml).trim();
            if (sigHtml && sigPlain && !htmlToPlainText(bodyHtml).includes(sigPlain)) {
              const appended = `${bodyHtml}<div style="margin-top: 12px;">${sigHtml}</div>`;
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
