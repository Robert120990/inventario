import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import DOMPurify from 'dompurify';
import {
  Send, X, RefreshCw, FileSpreadsheet, FileOutput, FileText,
  ClipboardCopy, Database, ChevronDown, ChevronUp, Table2,
  Maximize2, Minimize2, Save, Paperclip, MoreVertical, User, Check, UploadCloud, Users, Trash2,
  Sparkles, Wand2
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import { confirmAction } from '../Common/ConfirmDialog';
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
  escapeHtml,
  sanitizeEmailHtmlWithDomPurify
} from '../../utils/emailHtmlUtils';
import {
  DOCUMENT_TEMPLATE_DEFS,
  renderEmailTemplate,
  renderHtmlEmailTemplate,
  hasUnresolvedTemplateVariables,
  extractUnresolvedTemplateVariables,
  mergeRecipientEmail,
  resolveReplyRecipients,
  splitRecipientTokens,
  emailApiFetch,
  safeReadJson,
  formatEmailParty,
  resolveInlineCidImages,
  loadEmailDraft,
  saveEmailDraft,
  saveEmailDraftDetailed,
  clearEmailDraft,
  sortContactsByPriority
} from '../../utils/emailSettingsUtils';
import {
  formatCutEmailSubject,
  formatInsuranceCutEmailSubject,
  formatMovementsListEmailSubject,
  formatUploadedFilesEmailSubject,
  buildDynamicComposeSubject,
  buildDailyCutEmailTables,
  generateDailyCutAttachmentFile,
  buildInsuranceCutEmailTables,
  generateInsuranceCutAttachmentFile,
  buildSingleMovementEmailTable,
  generateSingleMovementAttachmentFile,
  buildMovementsListEmailTable,
  generateMovementsListAttachmentFile,
  buildSummaryEmailData
} from '../../utils/emailSystemDataBuilders';
import { CONTRACT_INFO } from '../../utils/contractRates';
import { formatDate, formatCurrency } from '../../utils/formatUtils';
import { notifyEmailSendFailed } from '../../utils/emailPushNotifications';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';
const EMPTY_ATTACHMENTS = [];
const AUTO_SUBJECT_PATTERN = /^(Corte Diario:|Corte del día|Corte de Seguro|Entrada del día|Salida del día|Movimientos del día|Entradas del día|Salidas del día|Movimientos desde|Entradas desde|Salidas desde|Movimientos hasta|Entradas hasta|Salidas hasta|Reporte de (Movimientos|Entradas|Salidas)|Envío de )/i;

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

const ComposeEmailModal = ({
  isOpen,
  onClose,
  onSent,
  replyTo = null,
  replyAll = false,
  replyPrefillText = '',
  forwardFrom = null,
  initialAttachments = EMPTY_ATTACHMENTS,
  signature = '',
  emailConfig = null
}) => {
  const {
    currentUser = null,
    movements = [],
    products = [],
    categoryUnits = {},
    dailyCuts = [],
    insuranceCuts = [],
    users = [],
    settings = {},
    contractRates,
    fetchProducts,
    fetchMovements,
    fetchDailyCuts,
    fetchDailyCutById,
    fetchInsuranceCuts,
    fetchInsuranceCutById,
    fetchNotifications,
    onDemandStatus,
    ensureOnlineForSensitiveAction,
    canView
  } = useInventory();

  const editorApiRef = useRef(null);
  const attachBoxRef = useRef(null);
  const overflowMenuRef = useRef(null);
  const backdropMouseDownRef = useRef(false);
  const lastInitKeyRef = useRef(null);
  const fetchedSourcesRef = useRef({ movements: false, daily_cuts: false, insurance_cuts: false });
  const defaultTemplateRef = useRef({ to: '', cc: '', bcc: '', bodyHtml: '' });
  const templateApplySeqRef = useRef(0);
  const appliedTemplateSnapshotRef = useRef(null);
  const draftOwnerId = currentUser?.id || 'anon';
  const [restoredDraftAt, setRestoredDraftAt] = useState(null);
  const [draftSavedAt, setDraftSavedAt] = useState(null);
  const [activeTemplateKey, setActiveTemplateKey] = useState('');
  const [applyingTemplate, setApplyingTemplate] = useState(false);

  const [isExpanded, setIsExpanded] = useState(false);
  const [showCcField, setShowCcField] = useState(false);
  const [showBccField, setShowBccField] = useState(false);
  const [showQuickContacts, setShowQuickContacts] = useState(false);
  const [showOverflowMenu, setShowOverflowMenu] = useState(false);
  const [subjectFocused, setSubjectFocused] = useState(false);
  const [isModalDragging, setIsModalDragging] = useState(false);

  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [pendingTo, setPendingTo] = useState('');
  const [pendingCc, setPendingCc] = useState('');
  const [pendingBcc, setPendingBcc] = useState('');

  const [subject, setSubject] = useState('');
  const [subjectIsAuto, setSubjectIsAuto] = useState(true);
  const [bodyHtml, setBodyHtml] = useState('');
  const [initialHtml, setInitialHtml] = useState('');
  const [editorResetKey, setEditorResetKey] = useState(0);
  const [attachments, setAttachments] = useState([]);
  const [saveToSent, setSaveToSent] = useState(true);
  const [sending, setSending] = useState(false);
  const [contactTarget, setContactTarget] = useState('to');

  // Copiloto IA (Gemini API)
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiTone, setAiTone] = useState('ejecutivo');
  const [aiLoading, setAiLoading] = useState(false);

  // Panel integrado de datos / Excel / PDF desde Movimientos y Cortes del sistema
  const [showSystemPicker, setShowSystemPicker] = useState(false);
  const [pickerSource, setPickerSource] = useState('movements'); // 'movements' | 'daily_cuts' | 'insurance_cuts'
  const [movementMode, setMovementMode] = useState('single'); // 'single' | 'range'
  const [movementSearch, setMovementSearch] = useState('');
  const [selectedMovementId, setSelectedMovementId] = useState('');
  const [movStartDate, setMovStartDate] = useState('');
  const [movEndDate, setMovEndDate] = useState('');
  const [movTypeFilter, setMovTypeFilter] = useState('all');

  const [selectedDailyCutId, setSelectedDailyCutId] = useState('');
  const [selectedInsuranceCutId, setSelectedInsuranceCutId] = useState('');
  const [dailyCutSearch, setDailyCutSearch] = useState('');
  const [insuranceCutSearch, setInsuranceCutSearch] = useState('');
  const [includeFullCutDetail, setIncludeFullCutDetail] = useState(true);
  const [busySystemAction, setBusySystemAction] = useState('');
  const [loadingSources, setLoadingSources] = useState({
    movements: false,
    daily_cuts: false,
    insurance_cuts: false
  });

  const canUseMovements = typeof canView === 'function'
    ? (canView('movements') || canView('summary') || canView('summary2'))
    : false;
  const canUseDailyCuts = typeof canView === 'function'
    ? canView('summary2')
    : false;
  const canUseInsuranceCuts = typeof canView === 'function'
    ? canView('insurance')
    : false;
  const canUseSummary = typeof canView === 'function'
    ? canView('summary')
    : false;
  const hasAnySystemPickerSource = canUseMovements || canUseDailyCuts || canUseInsuranceCuts;

  const maxFiles = Math.min(Number(emailConfig?.globalSettings?.maxAttachmentsCount || MAX_EMAIL_ATTACHMENTS), MAX_EMAIL_ATTACHMENTS);
  const maxTotalBytes = Math.min(Number(emailConfig?.globalSettings?.maxAttachmentMb || 10) * 1024 * 1024, MAX_EMAIL_TOTAL_BYTES);

  // Combinar contactos guardados con usuarios activos del sistema que tengan correo asignado
  const rawContacts = emailConfig?.contacts;
  const combinedContacts = useMemo(() => {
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

  useEffect(() => {
    if (!isOpen) {
      lastInitKeyRef.current = null;
      fetchedSourcesRef.current = { movements: false, daily_cuts: false, insurance_cuts: false };
      templateApplySeqRef.current += 1;
      appliedTemplateSnapshotRef.current = null;
      setActiveTemplateKey('');
      setApplyingTemplate(false);
      setIsExpanded(false);
      setShowOverflowMenu(false);
      setIsModalDragging(false);
      setShowAiPanel(false);
      setAiPrompt('');
      return;
    }
    const initKey = `${forwardFrom?.uid || 'none'}::${replyTo?.uid || 'none'}::${replyAll ? '1' : '0'}::${replyPrefillText ? replyPrefillText.slice(0, 48) : ''}::${draftOwnerId}`;
    if (lastInitKeyRef.current === initKey) return;
    lastInitKeyRef.current = initKey;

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
    setPendingTo('');
    setPendingCc('');
    setPendingBcc('');
    setShowSystemPicker(false);
    setShowAiPanel(false);
    setAiPrompt('');
    setShowOverflowMenu(false);
    setShowQuickContacts(false);
    setIsModalDragging(false);
    setDraftSavedAt(null);
    setActiveTemplateKey('');
    setApplyingTemplate(false);
    appliedTemplateSnapshotRef.current = null;
    setMovementSearch('');
    setDailyCutSearch('');
    setInsuranceCutSearch('');
    setRestoredDraftAt(null);

    let nextInitialHtml = '';
    let nextAttachments = [];
    let nextCc = '';
    let nextBcc = '';

    if (forwardFrom) {
      const origSubj = forwardFrom.subject || '';
      nextCc = emailConfig?.default_cc || '';
      nextBcc = emailConfig?.default_bcc || '';
      setTo('');
      setCc(nextCc);
      setBcc(nextBcc);
      setSubject(/^fwd?:/i.test(origSubj) ? origSubj : `Fwd: ${origSubj}`);
      setSubjectIsAuto(false);

      const fwdDate = forwardFrom.date ? new Date(forwardFrom.date).toLocaleString('es-SV') : '';
      const fwdFromStr = (forwardFrom.from || []).map((f) => formatEmailParty(f)).filter(Boolean).join(', ');
      const fwdToStr = (forwardFrom.to || []).map((t) => formatEmailParty(t)).filter(Boolean).join(', ');
      const fwdCcStr = (forwardFrom.cc || []).map((c) => formatEmailParty(c)).filter(Boolean).join(', ');
      const resolvedRawHtml = forwardFrom.html
        ? resolveInlineCidImages(String(forwardFrom.html), forwardFrom.attachments || [])
        : '';
      const fwdBody = resolvedRawHtml
        ? sanitizeEmailHtmlWithDomPurify(resolvedRawHtml, {
          FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
          FORBID_ATTR: ['onerror', 'onload', 'onclick']
        }, DOMPurify)
        : plainTextToHtml(forwardFrom.text || '');

      const fwdBlock = `<div style="margin: 14px 0 0 0; padding: 10px 12px; border-left: 3px solid #94a3b8; color: #334155;">
        <p style="margin: 0 0 6px 0; font-size: 12px; color: #475569;"><strong>---------- Mensaje reenviado ----------</strong><br>
        <strong>De:</strong> ${escapeHtml(fwdFromStr)}<br>
        <strong>Fecha:</strong> ${escapeHtml(fwdDate)}<br>
        <strong>Asunto:</strong> ${escapeHtml(origSubj)}<br>
        ${fwdToStr ? `<strong>Para:</strong> ${escapeHtml(fwdToStr)}<br>` : ''}
        ${fwdCcStr ? `<strong>CC:</strong> ${escapeHtml(fwdCcStr)}<br>` : ''}</p>
        ${fwdBody}
      </div>`;

      nextInitialHtml = `<p><br></p>${sigHtml}${fwdBlock}`;
      nextAttachments = Array.isArray(initialAttachments) ? initialAttachments.slice(0, maxFiles) : [];
    } else if (replyTo) {
      const resolvedReply = resolveReplyRecipients(replyTo, {
        ownEmail: emailConfig?.email || '',
        replyAll
      });
      const origSubj = replyTo.subject || '';
      nextCc = resolvedReply.cc;
      nextBcc = emailConfig?.default_bcc || '';
      setTo(resolvedReply.to);
      setCc(nextCc);
      setBcc(nextBcc);
      setSubject(/^re:/i.test(origSubj) ? origSubj : `Re: ${origSubj}`);
      setSubjectIsAuto(false);

      const quotedDate = replyTo.date ? new Date(replyTo.date).toLocaleString('es-SV') : '';
      const resolvedRawHtml = replyTo.html
        ? resolveInlineCidImages(String(replyTo.html), replyTo.attachments || [])
        : '';
      const quotedBody = resolvedRawHtml
        ? sanitizeEmailHtmlWithDomPurify(resolvedRawHtml, {
          FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
          FORBID_ATTR: ['onerror', 'onload', 'onclick']
        }, DOMPurify)
        : plainTextToHtml(replyTo.text || '');

      const quoteBlock = quotedBody
        ? `<blockquote style="margin: 12px 0 0 0; padding: 8px 12px; border-left: 3px solid #cbd5e1; color: #475569;">
            <p style="margin: 0 0 6px 0; font-size: 12px;"><strong>Mensaje original (${escapeHtml(quotedDate)}):</strong></p>
            ${quotedBody}
          </blockquote>`
        : '';

      const prefillHtml = replyPrefillText && String(replyPrefillText).trim()
        ? plainTextToHtml(replyPrefillText)
        : '<p><br></p>';
      nextInitialHtml = `${prefillHtml}${sigHtml}${quoteBlock}`;
    } else {
      const defaultTemplateHtml = sigHtml ? `<p><br></p>${sigHtml}` : '';
      defaultTemplateRef.current = {
        to: emailConfig?.default_to || '',
        cc: emailConfig?.default_cc || '',
        bcc: emailConfig?.default_bcc || '',
        bodyHtml: defaultTemplateHtml
      };
      const savedDraft = loadEmailDraft(draftOwnerId);
      if (savedDraft) {
        const restoredSubj = savedDraft.subject || '';
        nextCc = savedDraft.cc || emailConfig?.default_cc || '';
        nextBcc = savedDraft.bcc || emailConfig?.default_bcc || '';
        setTo(savedDraft.to || emailConfig?.default_to || '');
        setCc(nextCc);
        setBcc(nextBcc);
        setSubject(restoredSubj);
        setSubjectIsAuto(!restoredSubj.trim() || AUTO_SUBJECT_PATTERN.test(restoredSubj.trim()));
        nextInitialHtml = savedDraft.bodyHtml || defaultTemplateHtml;
        setRestoredDraftAt(savedDraft.updatedAt || new Date().toISOString());
      } else {
        nextCc = emailConfig?.default_cc || '';
        nextBcc = emailConfig?.default_bcc || '';
        setTo(emailConfig?.default_to || '');
        setCc(nextCc);
        setBcc(nextBcc);
        setSubject('');
        setSubjectIsAuto(true);
        nextInitialHtml = defaultTemplateHtml;
      }
    }
    setShowCcField(Boolean(String(nextCc || '').trim()));
    setShowBccField(Boolean(String(nextBcc || '').trim()));
    setInitialHtml(nextInitialHtml);
    setBodyHtml(nextInitialHtml);
    setEditorResetKey((k) => k + 1);
    setAttachments(nextAttachments);
  }, [isOpen, replyTo, replyAll, replyPrefillText, forwardFrom, initialAttachments, maxFiles, signature, emailConfig, draftOwnerId]);

  // Autoguardado local de borradores para correos nuevos (solo si hay cambios reales respecto a la plantilla/firma inicial)
  useEffect(() => {
    if (!isOpen || replyTo || forwardFrom || sending) return undefined;
    const timer = setTimeout(() => {
      const effTo = mergeRecipientEmail(to, pendingTo) || to;
      const effCc = mergeRecipientEmail(cc, pendingCc) || cc;
      const effBcc = mergeRecipientEmail(bcc, pendingBcc) || bcc;
      const base = defaultTemplateRef.current;
      const normalizePlain = (h) => htmlToPlainText(String(h || '')).replace(/\s+/g, ' ').trim();
      const hasUserEdits = Boolean(
        subject.trim() ||
        effTo.trim() !== String(base.to || '').trim() ||
        effCc.trim() !== String(base.cc || '').trim() ||
        effBcc.trim() !== String(base.bcc || '').trim() ||
        normalizePlain(bodyHtml) !== normalizePlain(base.bodyHtml)
      );
      if (!hasUserEdits) {
        clearEmailDraft(draftOwnerId);
        return;
      }
      saveEmailDraft(draftOwnerId, {
        to: effTo,
        cc: effCc,
        bcc: effBcc,
        subject,
        bodyHtml
      });
    }, 550);
    return () => clearTimeout(timer);
  }, [isOpen, replyTo, forwardFrom, sending, draftOwnerId, to, cc, bcc, pendingTo, pendingCc, pendingBcc, subject, bodyHtml]);

  // Garantizar que la pestaña activa del selector corresponda a una fuente habilitada
  useEffect(() => {
    if (!hasAnySystemPickerSource) return;
    if (pickerSource === 'movements' && !canUseMovements) {
      setPickerSource(canUseDailyCuts ? 'daily_cuts' : 'insurance_cuts');
    } else if (pickerSource === 'daily_cuts' && !canUseDailyCuts) {
      setPickerSource(canUseMovements ? 'movements' : 'insurance_cuts');
    } else if (pickerSource === 'insurance_cuts' && !canUseInsuranceCuts) {
      setPickerSource(canUseMovements ? 'movements' : 'daily_cuts');
    }
  }, [hasAnySystemPickerSource, pickerSource, canUseMovements, canUseDailyCuts, canUseInsuranceCuts]);

  const loadPickerSource = useCallback(async (source, { force = false, silent = true } = {}) => {
    if (!force && fetchedSourcesRef.current[source]) return;
    fetchedSourcesRef.current[source] = true;
    setLoadingSources((prev) => ({ ...prev, [source]: true }));
    try {
      if (source === 'movements' && typeof fetchMovements === 'function') {
        await fetchMovements();
      } else if (source === 'daily_cuts' && typeof fetchDailyCuts === 'function') {
        await fetchDailyCuts({ summary: true });
      } else if (source === 'insurance_cuts' && typeof fetchInsuranceCuts === 'function') {
        await fetchInsuranceCuts();
      }
      if (!silent) {
        toast.success('Lista actualizada.');
      }
    } catch {
      fetchedSourcesRef.current[source] = false;
      if (!silent) {
        toast.error('No se pudo actualizar la lista desde el servidor.');
      }
    } finally {
      setLoadingSources((prev) => ({ ...prev, [source]: false }));
    }
  }, [fetchMovements, fetchDailyCuts, fetchInsuranceCuts]);

  // Precargar colecciones faltantes al abrir el modal o expandir el selector (incl. cortes de seguro que no vienen en /api/bootstrap)
  useEffect(() => {
    if (!isOpen) return;
    if (canUseMovements && movements.length === 0) {
      loadPickerSource('movements');
    }
    if (canUseDailyCuts && dailyCuts.length === 0) {
      loadPickerSource('daily_cuts');
    }
    if (canUseInsuranceCuts && insuranceCuts.length === 0) {
      loadPickerSource('insurance_cuts');
    }
  }, [
    isOpen,
    showSystemPicker,
    canUseMovements,
    canUseDailyCuts,
    canUseInsuranceCuts,
    movements.length,
    dailyCuts.length,
    insuranceCuts.length,
    loadPickerSource
  ]);

  const filteredSingleMovements = useMemo(() => {
    const q = movementSearch.trim().toLowerCase();
    const sorted = [...movements].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    if (!q) return sorted.slice(0, 120);
    return sorted.filter((m) => (
      String(m.equipment || '').toLowerCase().includes(q) ||
      String(m.refNumber || '').toLowerCase().includes(q) ||
      String(m.refType || '').toLowerCase().includes(q) ||
      String(m.carrier || '').toLowerCase().includes(q) ||
      String(m.date || '').toLowerCase().includes(q)
    )).slice(0, 120);
  }, [movements, movementSearch]);

  const filteredDailyCuts = useMemo(() => {
    const q = dailyCutSearch.trim().toLowerCase();
    const sorted = [...dailyCuts].sort((a, b) => (
      String(b.endDate || b.startDate || b.created_at || '').localeCompare(
        String(a.endDate || a.startDate || a.created_at || '')
      )
    ));
    if (!q) return sorted;
    return sorted.filter((c) => (
      String(c.title || '').toLowerCase().includes(q) ||
      String(c.startDate || '').toLowerCase().includes(q) ||
      String(c.endDate || '').toLowerCase().includes(q) ||
      String(c.clientName || '').toLowerCase().includes(q)
    ));
  }, [dailyCuts, dailyCutSearch]);

  const filteredInsuranceCuts = useMemo(() => {
    const q = insuranceCutSearch.trim().toLowerCase();
    const sorted = [...insuranceCuts].sort((a, b) => (
      String(b.cutoffDate || b.created_at || '').localeCompare(
        String(a.cutoffDate || a.created_at || '')
      )
    ));
    if (!q) return sorted;
    return sorted.filter((c) => (
      String(c.title || '').toLowerCase().includes(q) ||
      String(c.cutoffDate || '').toLowerCase().includes(q) ||
      String(c.customerName || '').toLowerCase().includes(q) ||
      String(c.warehouseName || '').toLowerCase().includes(q)
    ));
  }, [insuranceCuts, insuranceCutSearch]);

  useEffect(() => {
    if (filteredSingleMovements.length === 0) {
      if (selectedMovementId) setSelectedMovementId('');
      return;
    }
    if (!filteredSingleMovements.some((m) => String(m.id) === String(selectedMovementId))) {
      setSelectedMovementId(String(filteredSingleMovements[0].id));
    }
  }, [filteredSingleMovements, selectedMovementId]);

  useEffect(() => {
    if (filteredDailyCuts.length === 0) {
      if (selectedDailyCutId) setSelectedDailyCutId('');
      return;
    }
    if (!filteredDailyCuts.some((c) => String(c.id) === String(selectedDailyCutId))) {
      setSelectedDailyCutId(String(filteredDailyCuts[0].id));
    }
  }, [filteredDailyCuts, selectedDailyCutId]);

  useEffect(() => {
    if (filteredInsuranceCuts.length === 0) {
      if (selectedInsuranceCutId) setSelectedInsuranceCutId('');
      return;
    }
    if (!filteredInsuranceCuts.some((c) => String(c.id) === String(selectedInsuranceCutId))) {
      setSelectedInsuranceCutId(String(filteredInsuranceCuts[0].id));
    }
  }, [filteredInsuranceCuts, selectedInsuranceCutId]);

  const selectedMovementObj = useMemo(
    () => movements.find((m) => String(m.id) === String(selectedMovementId)) || null,
    [movements, selectedMovementId]
  );
  const selectedDailyCutObj = useMemo(
    () => dailyCuts.find((c) => String(c.id) === String(selectedDailyCutId)) || null,
    [dailyCuts, selectedDailyCutId]
  );
  const selectedInsuranceCutObj = useMemo(
    () => insuranceCuts.find((c) => String(c.id) === String(selectedInsuranceCutId)) || null,
    [insuranceCuts, selectedInsuranceCutId]
  );

  const rangeFilteredMovements = useMemo(() => {
    return [...movements]
      .filter((m) => {
        const d = String(m.date || '').slice(0, 10);
        if (movStartDate && d < movStartDate) return false;
        if (movEndDate && d > movEndDate) return false;
        if (movTypeFilter !== 'all' && m.type !== movTypeFilter) return false;
        return true;
      })
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  }, [movements, movStartDate, movEndDate, movTypeFilter]);

  const suggestedSystemSubject = useMemo(() => buildDynamicComposeSubject({
    pickerSource,
    movementMode,
    movement: selectedMovementObj,
    rangeCount: rangeFilteredMovements.length,
    startDate: movStartDate,
    endDate: movEndDate,
    typeFilter: movTypeFilter,
    dailyCut: selectedDailyCutObj,
    insuranceCut: selectedInsuranceCutObj
  }), [
    pickerSource,
    movementMode,
    selectedMovementObj,
    rangeFilteredMovements.length,
    movStartDate,
    movEndDate,
    movTypeFilter,
    selectedDailyCutObj,
    selectedInsuranceCutObj
  ]);

  const applyAutoSubjectIfAllowed = useCallback((nextSubject) => {
    const clean = String(nextSubject || '').trim();
    if (!clean) return;
    if (subjectIsAuto || !subject.trim() || AUTO_SUBJECT_PATTERN.test(subject.trim())) {
      setSubject(clean);
      setSubjectIsAuto(true);
    }
  }, [subjectIsAuto, subject]);

  // Actualizar el asunto en vivo cuando el usuario cambia de día, movimiento, rango o tipo de corte en el selector
  useEffect(() => {
    if (!isOpen || !showSystemPicker || replyTo || forwardFrom || activeTemplateKey) return;
    if (!suggestedSystemSubject) return;
    if (subjectIsAuto || !subject.trim() || AUTO_SUBJECT_PATTERN.test(subject.trim())) {
      if (subject !== suggestedSystemSubject) {
        setSubject(suggestedSystemSubject);
        setSubjectIsAuto(true);
      }
    }
  }, [isOpen, showSystemPicker, replyTo, forwardFrom, activeTemplateKey, suggestedSystemSubject, subjectIsAuto, subject]);

  const requestSafeClose = useCallback(async () => {
    if (sending) return;
    if (replyTo || forwardFrom) {
      const normalizePlain = (h) => htmlToPlainText(String(h || '')).replace(/\s+/g, ' ').trim();
      const hasTypedReply = normalizePlain(bodyHtml) !== normalizePlain(initialHtml) || attachments.length > (Array.isArray(initialAttachments) ? initialAttachments.length : 0);
      if (hasTypedReply) {
        const ok = await confirmAction({
          title: 'Descartar respuesta',
          message: 'Tienes texto o adjuntos sin enviar en esta respuesta/reenvío. ¿Deseas cerrar y descartar los cambios?',
          confirmLabel: 'Descartar y cerrar',
          cancelLabel: 'Seguir editando',
          variant: 'danger'
        });
        if (!ok) return;
      }
    }
    onClose?.();
  }, [sending, replyTo, forwardFrom, bodyHtml, initialHtml, attachments.length, initialAttachments, onClose]);

  useEffect(() => {
    if (!showOverflowMenu) return undefined;
    const handleOutside = (e) => {
      if (overflowMenuRef.current && !overflowMenuRef.current.contains(e.target)) {
        setShowOverflowMenu(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showOverflowMenu]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape' || sending) return;
      if (typeof document !== 'undefined' && document.querySelector('[data-email-preview-modal="true"], [data-email-config-modal="true"]')) {
        return;
      }
      if (isModalDragging) {
        setIsModalDragging(false);
      } else if (showOverflowMenu) {
        setShowOverflowMenu(false);
      } else if (isExpanded) {
        setIsExpanded(false);
      } else {
        requestSafeClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, sending, isModalDragging, showOverflowMenu, isExpanded, requestSafeClose]);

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

  const inlineImageBytes = useMemo(() => estimateInlineDataImagesBytes(bodyHtml), [bodyHtml]);

  const appendGeneratedAttachment = useCallback((generatedFile) => {
    if (!generatedFile || !generatedFile.contentBase64) {
      toast.error('No se pudo generar el archivo solicitado.');
      return false;
    }
    if (attachments.some((a) => a.filename === generatedFile.filename)) {
      toast.success(`"${generatedFile.filename}" ya está adjuntado.`);
      return true;
    }
    if (attachments.length + 1 > maxFiles) {
      toast.error(`Máximo ${maxFiles} archivos adjuntos por correo.`);
      return false;
    }
    const currentBytes = attachments.reduce((acc, f) => acc + Number(f.size || 0), 0) + inlineImageBytes;
    if (currentBytes + Number(generatedFile.size || 0) > maxTotalBytes) {
      toast.error(`Agregar "${generatedFile.filename}" superaría el límite de ${(maxTotalBytes / (1024 * 1024)).toFixed(0)} MB.`);
      return false;
    }
    setAttachments((prev) => [...prev, generatedFile]);
    toast.success(`Adjuntado: ${generatedFile.filename}`);
    return true;
  }, [attachments, inlineImageBytes, maxFiles, maxTotalBytes]);

  const insertTableIntoMessage = useCallback((tableHtml, suggestedSubject = '') => {
    if (!tableHtml) {
      toast.error('No hay datos para insertar.');
      return;
    }
    if (suggestedSubject) {
      applyAutoSubjectIfAllowed(suggestedSubject);
    }
    if (editorApiRef.current?.insertHtml) {
      editorApiRef.current.insertHtml(tableHtml);
    } else {
      const next = `${tableHtml}${bodyHtml}`;
      setInitialHtml(next);
      setBodyHtml(next);
      setEditorResetKey((k) => k + 1);
    }
    toast.success('Tabla de datos insertada en el cuerpo del correo.');
  }, [applyAutoSubjectIfAllowed, bodyHtml]);

  const getEffectiveSignatureHtml = useCallback(() => {
    const effectiveSigText = signature || emailConfig?.signature || emailConfig?.globalSettings?.defaultSignature || '';
    const effectiveSigHtml = emailConfig?.signature_html
      || (effectiveSigText ? `<p style="margin: 12px 0 8px 0; color: #475569;">--<br>${escapeHtml(effectiveSigText).replace(/\r\n?|\n/g, '<br>')}</p>` : '')
      || emailConfig?.globalSettings?.defaultSignatureHtml
      || '';
    return effectiveSigHtml ? `<div style="margin-top: 12px;">${effectiveSigHtml}</div>` : '';
  }, [signature, emailConfig]);

  const resolveFullDailyCut = useCallback(async (cutId, poolList = dailyCuts) => {
    const list = Array.isArray(poolList) ? poolList : [];
    const base = list.find((c) => String(c.id) === String(cutId));
    if (!base) return null;
    if (base.isSummaryOnly && typeof fetchDailyCutById === 'function') {
      const loaded = await fetchDailyCutById(base.id);
      return loaded || base;
    }
    return base;
  }, [dailyCuts, fetchDailyCutById]);

  const resolveFullInsuranceCut = useCallback(async (cutId, poolList = insuranceCuts) => {
    const list = Array.isArray(poolList) ? poolList : [];
    const base = list.find((c) => String(c.id) === String(cutId));
    if (!base) return null;
    if ((!Array.isArray(base.rowsData) || base.rowsData.length === 0) && typeof fetchInsuranceCutById === 'function') {
      const loaded = await fetchInsuranceCutById(base.id);
      return loaded || base;
    }
    return base;
  }, [insuranceCuts, fetchInsuranceCutById]);

  const hydratePendingTemplateVariables = useCallback((variables, extraTableHtmlToAppend = '') => {
    if (!variables || typeof variables !== 'object') return false;
    const subjectHasTokens = hasUnresolvedTemplateVariables(subject);
    const bodyHasTokens = hasUnresolvedTemplateVariables(bodyHtml);
    if (!subjectHasTokens && !bodyHasTokens) return false;

    if (subjectHasTokens) {
      const nextSubj = renderEmailTemplate(subject, variables);
      if (nextSubj !== subject) {
        setSubject(nextSubj);
        setSubjectIsAuto(false);
      }
    }
    if (bodyHasTokens) {
      const renderedHtml = renderHtmlEmailTemplate(bodyHtml, variables);
      const nextHtml = extraTableHtmlToAppend ? `${renderedHtml}${extraTableHtmlToAppend}` : renderedHtml;
      setInitialHtml(nextHtml);
      setBodyHtml(nextHtml);
      setEditorResetKey((k) => k + 1);
      return true;
    }
    return false;
  }, [subject, bodyHtml]);

  const handleApplyDocumentTemplate = useCallback(async (tplKey, options = {}) => {
    if (!tplKey) return;
    const { silent = false, preserveRecipients = false } = options;
    const userTpl = emailConfig?.templates?.[tplKey];
    const def = DOCUMENT_TEMPLATE_DEFS.find((d) => d.key === tplKey);
    if (!def && !userTpl) return;

    const seq = ++templateApplySeqRef.current;
    setApplyingTemplate(true);
    const isCompactViewport = typeof window !== 'undefined' && window.innerWidth <= 768;
    try {
      const defaultClientName = contractRates?.clientName || CONTRACT_INFO.clientName;
      let variables = {};
      let tableHtml = '';
      let sourceLabel = '';
      let warning = '';
      let sourceSignature = tplKey;

      if (tplKey === 'daily_cut') {
        if (!canUseDailyCuts) {
          variables = { cliente: defaultClientName };
          warning = 'Plantilla insertada sin datos del corte: tu usuario no tiene permiso para consultar Cortes Diarios.';
        } else {
          let cutsPool = Array.isArray(dailyCuts) ? dailyCuts : [];
          if (cutsPool.length === 0 && typeof fetchDailyCuts === 'function') {
            const fetched = await fetchDailyCuts({ summary: true });
            if (Array.isArray(fetched)) cutsPool = fetched;
          }
          const sortedCuts = [...cutsPool].sort((a, b) => (
            String(b.endDate || b.startDate || b.created_at || '').localeCompare(
              String(a.endDate || a.startDate || a.created_at || '')
            )
          ));
          const targetCut = sortedCuts.find((c) => String(c.id) === String(selectedDailyCutId)) || sortedCuts[0] || null;
          if (!targetCut) {
            variables = { cliente: defaultClientName };
            warning = 'No hay Cortes Diarios guardados para llenar las variables de la plantilla.';
          } else {
            const fullCut = await resolveFullDailyCut(targetCut.id, cutsPool) || targetCut;
            const built = buildDailyCutEmailTables(fullCut, { includeDetail: false, contractRates });
            variables = built.templateVariables || {};
            tableHtml = built.summaryOnlyHtml || '';
            sourceLabel = fullCut.title || built.subject || '';
            sourceSignature = `daily_cut:${fullCut.id}`;
            if (seq === templateApplySeqRef.current) {
              setPickerSource('daily_cuts');
              setSelectedDailyCutId(String(fullCut.id));
              if (!silent && hasAnySystemPickerSource && !isCompactViewport) setShowSystemPicker(true);
            }
          }
        }
      } else if (tplKey === 'insurance_cut') {
        if (!canUseInsuranceCuts) {
          variables = { cliente: defaultClientName };
          warning = 'Plantilla insertada sin datos del corte: tu usuario no tiene permiso para consultar Cortes de Seguro.';
        } else {
          let cutsPool = Array.isArray(insuranceCuts) ? insuranceCuts : [];
          if (cutsPool.length === 0 && typeof fetchInsuranceCuts === 'function') {
            const fetched = await fetchInsuranceCuts();
            if (Array.isArray(fetched)) cutsPool = fetched;
          }
          const sortedCuts = [...cutsPool].sort((a, b) => (
            String(b.cutoffDate || b.created_at || '').localeCompare(
              String(a.cutoffDate || a.created_at || '')
            )
          ));
          const targetCut = sortedCuts.find((c) => String(c.id) === String(selectedInsuranceCutId)) || sortedCuts[0] || null;
          if (!targetCut) {
            variables = { cliente: defaultClientName };
            warning = 'No hay Cortes de Seguro guardados para llenar las variables de la plantilla.';
          } else {
            const fullCut = await resolveFullInsuranceCut(targetCut.id, cutsPool) || targetCut;
            const built = buildInsuranceCutEmailTables(fullCut, { includeDetail: false, contractRates });
            variables = built.templateVariables || {};
            tableHtml = built.summaryOnlyHtml || '';
            sourceLabel = fullCut.title || built.subject || '';
            sourceSignature = `insurance_cut:${fullCut.id}`;
            if (seq === templateApplySeqRef.current) {
              setPickerSource('insurance_cuts');
              setSelectedInsuranceCutId(String(fullCut.id));
              if (!silent && hasAnySystemPickerSource && !isCompactViewport) setShowSystemPicker(true);
            }
          }
        }
      } else if (tplKey === 'summary') {
        if (!canUseSummary && !canUseMovements) {
          variables = { cliente: defaultClientName };
          warning = 'Plantilla insertada sin totales: tu usuario no tiene permiso para consultar el Resumen de Actividad.';
        } else {
          let effectiveMovements = Array.isArray(movements) ? movements : [];
          let effectiveProducts = Array.isArray(products) ? products : [];
          const loads = [];
          if (effectiveMovements.length === 0 && typeof fetchMovements === 'function') {
            loads.push(fetchMovements().then((res) => { if (Array.isArray(res)) effectiveMovements = res; }));
          }
          if (effectiveProducts.length === 0 && typeof fetchProducts === 'function') {
            loads.push(fetchProducts().then((res) => { if (Array.isArray(res)) effectiveProducts = res; }));
          }
          if (loads.length > 0) await Promise.all(loads);
          const built = buildSummaryEmailData({
            products: effectiveProducts,
            movements: effectiveMovements,
            categoryUnits,
            startDate: movStartDate,
            endDate: movEndDate,
            contractRates
          });
          variables = built.templateVariables || {};
          tableHtml = built.summaryOnlyHtml || '';
          sourceLabel = `${built.templateVariables.fecha_inicio} al ${built.templateVariables.fecha_fin}`;
          sourceSignature = `summary:${built.startDate}:${built.endDate}`;
        }
      } else if (tplKey === 'movement') {
        if (!canUseMovements) {
          warning = 'Plantilla insertada sin datos: tu usuario no tiene permiso para consultar Movimientos.';
        } else {
          let effectiveMovements = Array.isArray(movements) ? movements : [];
          let effectiveProducts = Array.isArray(products) ? products : [];
          const loads = [];
          if (effectiveMovements.length === 0 && typeof fetchMovements === 'function') {
            loads.push(fetchMovements().then((res) => { if (Array.isArray(res)) effectiveMovements = res; }));
          }
          if (effectiveProducts.length === 0 && typeof fetchProducts === 'function') {
            loads.push(fetchProducts().then((res) => { if (Array.isArray(res)) effectiveProducts = res; }));
          }
          if (loads.length > 0) await Promise.all(loads);
          const sortedMovs = [...effectiveMovements].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
          const targetMov = sortedMovs.find((m) => String(m.id) === String(selectedMovementId)) || sortedMovs[0] || null;
          if (!targetMov) {
            warning = 'No hay movimientos registrados para llenar las variables de la plantilla.';
          } else {
            const built = buildSingleMovementEmailTable(targetMov, {
              products: effectiveProducts,
              settings,
              contractRates
            });
            variables = built.templateVariables || {};
            tableHtml = built.html || '';
            sourceLabel = built.subject || `#${targetMov.refNumber || targetMov.id}`;
            sourceSignature = `movement:${targetMov.id}`;
            if (seq === templateApplySeqRef.current) {
              setPickerSource('movements');
              setMovementMode('single');
              setSelectedMovementId(String(targetMov.id));
              if (!silent && hasAnySystemPickerSource && !isCompactViewport) setShowSystemPicker(true);
            }
          }
        }
      } else if (tplKey === 'movements_list') {
        if (!canUseMovements) {
          warning = 'Plantilla insertada sin datos: tu usuario no tiene permiso para consultar Movimientos.';
        } else {
          let effectiveMovements = Array.isArray(movements) ? movements : [];
          let effectiveProducts = Array.isArray(products) ? products : [];
          const loads = [];
          if (effectiveMovements.length === 0 && typeof fetchMovements === 'function') {
            loads.push(fetchMovements().then((res) => { if (Array.isArray(res)) effectiveMovements = res; }));
          }
          if (effectiveProducts.length === 0 && typeof fetchProducts === 'function') {
            loads.push(fetchProducts().then((res) => { if (Array.isArray(res)) effectiveProducts = res; }));
          }
          if (loads.length > 0) await Promise.all(loads);
          const filtered = [...effectiveMovements]
            .filter((m) => {
              const d = String(m.date || '').slice(0, 10);
              if (movStartDate && d < movStartDate) return false;
              if (movEndDate && d > movEndDate) return false;
              if (movTypeFilter !== 'all' && m.type !== movTypeFilter) return false;
              return true;
            })
            .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
          const built = buildMovementsListEmailTable(filtered, {
            products: effectiveProducts,
            startDate: movStartDate,
            endDate: movEndDate,
            typeFilter: movTypeFilter
          });
          variables = built.templateVariables || {};
          tableHtml = built.html || '';
          sourceLabel = `${filtered.length} movimiento(s)`;
          sourceSignature = `movements_list:${movStartDate}:${movEndDate}:${movTypeFilter}:${filtered.length}`;
          if (filtered.length === 0) {
            warning = 'No hay movimientos en el rango seleccionado; los totales se muestran en 0.';
          }
          if (seq === templateApplySeqRef.current) {
            setPickerSource('movements');
            setMovementMode('range');
            if (!silent && hasAnySystemPickerSource && !isCompactViewport) setShowSystemPicker(true);
          }
        }
      }

      if (seq !== templateApplySeqRef.current) return;

      const rawSubject = (userTpl?.subject && String(userTpl.subject).trim())
        ? userTpl.subject
        : (def?.defaultSubject || '');
      const rawBody = (userTpl?.body && String(userTpl.body).trim())
        ? userTpl.body
        : (def?.defaultBody || '');

      const renderedSubject = renderEmailTemplate(rawSubject, variables);
      const renderedBody = renderEmailTemplate(rawBody, variables);

      if (renderedSubject) {
        setSubject(renderedSubject);
        setSubjectIsAuto(false);
      }
      if (!preserveRecipients) {
        if (userTpl?.to) setTo(userTpl.to);
        if (userTpl?.cc) {
          setCc(userTpl.cc);
          setShowCcField(true);
        }
        if (userTpl?.bcc) {
          setBcc(userTpl.bcc);
          setShowBccField(true);
        }
      }

      const autoIncludeTable = typeof userTpl?.includeTable === 'boolean'
        ? userTpl.includeTable
        : Boolean(emailConfig?.preferences?.autoIncludeTable);
      const sigHtml = getEffectiveSignatureHtml();
      const nextHtml = `${plainTextToHtml(renderedBody)}${sigHtml}${autoIncludeTable && tableHtml ? tableHtml : ''}`;
      const normalizedPlain = htmlToPlainText(nextHtml).replace(/\s+/g, ' ').trim();

      setInitialHtml(nextHtml);
      setBodyHtml(nextHtml);
      setEditorResetKey((k) => k + 1);
      setActiveTemplateKey(tplKey);
      appliedTemplateSnapshotRef.current = {
        tplKey,
        renderedPlainText: normalizedPlain,
        sourceSignature
      };

      if (!silent) {
        if (warning) {
          toast(warning, { icon: '⚠️' });
        } else if (sourceLabel) {
          toast.success(`Plantilla "${def?.label || tplKey}" aplicada (${sourceLabel}).`);
        } else {
          toast.success(`Plantilla "${def?.label || tplKey}" aplicada.`);
        }
      }
    } catch (err) {
      if (seq === templateApplySeqRef.current && !silent) {
        toast.error(err?.message || 'No se pudieron cargar los datos para la plantilla.');
      }
    } finally {
      if (seq === templateApplySeqRef.current) {
        setApplyingTemplate(false);
      }
    }
  }, [
    emailConfig,
    contractRates,
    canUseDailyCuts,
    canUseInsuranceCuts,
    canUseSummary,
    canUseMovements,
    hasAnySystemPickerSource,
    dailyCuts,
    insuranceCuts,
    movements,
    products,
    categoryUnits,
    settings,
    selectedDailyCutId,
    selectedInsuranceCutId,
    selectedMovementId,
    movStartDate,
    movEndDate,
    movTypeFilter,
    fetchDailyCuts,
    fetchInsuranceCuts,
    fetchMovements,
    fetchProducts,
    resolveFullDailyCut,
    resolveFullInsuranceCut,
    getEffectiveSignatureHtml
  ]);

  // Si el usuario cambió el registro seleccionado en el selector del sistema tras aplicar una plantilla
  // y aún no ha editado el texto manualmente (o quedan marcadores {{...}}), actualizar la plantilla en vivo.
  useEffect(() => {
    if (!isOpen || replyTo || forwardFrom || !activeTemplateKey || applyingTemplate) return;
    const snap = appliedTemplateSnapshotRef.current;
    if (!snap || snap.tplKey !== activeTemplateKey) return;

    let currentSig = '';
    if (activeTemplateKey === 'daily_cut' && pickerSource === 'daily_cuts' && selectedDailyCutId) {
      currentSig = `daily_cut:${selectedDailyCutId}`;
    } else if (activeTemplateKey === 'insurance_cut' && pickerSource === 'insurance_cuts' && selectedInsuranceCutId) {
      currentSig = `insurance_cut:${selectedInsuranceCutId}`;
    } else if (activeTemplateKey === 'movement' && pickerSource === 'movements' && movementMode === 'single' && selectedMovementId) {
      currentSig = `movement:${selectedMovementId}`;
    } else if (activeTemplateKey === 'movements_list' && pickerSource === 'movements' && movementMode === 'range') {
      currentSig = `movements_list:${movStartDate}:${movEndDate}:${movTypeFilter}:${rangeFilteredMovements.length}`;
    }
    if (!currentSig || currentSig === snap.sourceSignature) return;

    const currentPlain = htmlToPlainText(String(bodyHtml || '')).replace(/\s+/g, ' ').trim();
    const untouched = currentPlain === snap.renderedPlainText;
    const stillHasTokens = hasUnresolvedTemplateVariables(subject) || hasUnresolvedTemplateVariables(currentPlain);
    if (untouched || stillHasTokens) {
      handleApplyDocumentTemplate(activeTemplateKey, { silent: true, preserveRecipients: true });
    }
  }, [
    isOpen,
    replyTo,
    forwardFrom,
    activeTemplateKey,
    applyingTemplate,
    pickerSource,
    movementMode,
    selectedDailyCutId,
    selectedInsuranceCutId,
    selectedMovementId,
    movStartDate,
    movEndDate,
    movTypeFilter,
    rangeFilteredMovements.length,
    bodyHtml,
    subject,
    handleApplyDocumentTemplate
  ]);

  const handleSystemAction = async (actionType, format = 'table') => {
    setBusySystemAction(`${actionType}:${format}`);
    try {
      if (pickerSource === 'movements') {
        if (movementMode === 'single') {
          const mov = movements.find((m) => String(m.id) === String(selectedMovementId));
          if (!mov) {
            toast.error('Selecciona primero un movimiento.');
            return;
          }
          if (actionType === 'insert' || actionType === 'copy') {
            const built = buildSingleMovementEmailTable(mov, { products, settings, contractRates });
            if (actionType === 'insert') {
              const replaced = hydratePendingTemplateVariables(built.templateVariables, built.html);
              if (replaced) {
                if (built.subject) applyAutoSubjectIfAllowed(built.subject);
                toast.success('Plantilla completada y tabla de datos insertada en el correo.');
              } else {
                insertTableIntoMessage(built.html, built.subject);
              }
            } else {
              const cp = await copyRichTableToClipboard({ html: built.html });
              if (cp.ok) toast.success('Datos del movimiento copiados (listos para pegar en Excel o Correo).');
              else toast.error(cp.error);
            }
          } else {
            const file = await generateSingleMovementAttachmentFile(mov, format, { products, settings, contractRates });
            const built = buildSingleMovementEmailTable(mov, { products, settings, contractRates });
            hydratePendingTemplateVariables(built.templateVariables);
            applyAutoSubjectIfAllowed(built.subject);
            appendGeneratedAttachment(file);
          }
        } else {
          if (rangeFilteredMovements.length === 0) {
            toast.error('No hay movimientos en el rango seleccionado.');
            return;
          }
          const built = buildMovementsListEmailTable(rangeFilteredMovements, {
            products,
            startDate: movStartDate,
            endDate: movEndDate,
            typeFilter: movTypeFilter
          });
          if (actionType === 'insert' || actionType === 'copy') {
            if (actionType === 'insert') {
              const replaced = hydratePendingTemplateVariables(built.templateVariables, built.html);
              if (replaced) {
                if (built.subject) applyAutoSubjectIfAllowed(built.subject);
                toast.success('Plantilla completada y tabla de datos insertada en el correo.');
              } else {
                insertTableIntoMessage(built.html, built.subject);
              }
            } else {
              const cp = await copyRichTableToClipboard({ html: built.html });
              if (cp.ok) toast.success(`Tabla de ${rangeFilteredMovements.length} movimiento(s) copiada al portapapeles.`);
              else toast.error(cp.error);
            }
          } else {
            const file = await generateMovementsListAttachmentFile(rangeFilteredMovements, format, {
              products,
              settings,
              contractRates,
              typeFilter: movTypeFilter
            });
            hydratePendingTemplateVariables(built.templateVariables);
            applyAutoSubjectIfAllowed(formatMovementsListEmailSubject({
              count: rangeFilteredMovements.length,
              startDate: movStartDate,
              endDate: movEndDate,
              typeFilter: movTypeFilter
            }));
            appendGeneratedAttachment(file);
          }
        }
      } else if (pickerSource === 'daily_cuts') {
        const cut = await resolveFullDailyCut(selectedDailyCutId);
        if (!cut) {
          toast.error('Selecciona un corte diario.');
          return;
        }
        const built = buildDailyCutEmailTables(cut, { includeDetail: includeFullCutDetail, contractRates });
        if (actionType === 'insert' || actionType === 'copy') {
          if (actionType === 'insert') {
            const replaced = hydratePendingTemplateVariables(built.templateVariables, built.html);
            if (replaced) {
              if (built.subject) applyAutoSubjectIfAllowed(built.subject);
              toast.success('Plantilla completada y tabla del corte insertada en el correo.');
            } else {
              insertTableIntoMessage(built.html, built.subject);
            }
          } else {
            const cp = await copyRichTableToClipboard({ html: built.html });
            if (cp.ok) toast.success('Datos del corte copiados (listos para pegar en Excel o Correo).');
            else toast.error(cp.error);
          }
        } else {
          const file = await generateDailyCutAttachmentFile(cut, format, { contractRates });
          hydratePendingTemplateVariables(built.templateVariables);
          applyAutoSubjectIfAllowed(formatCutEmailSubject(cut));
          appendGeneratedAttachment(file);
        }
      } else if (pickerSource === 'insurance_cuts') {
        const cut = await resolveFullInsuranceCut(selectedInsuranceCutId);
        if (!cut) {
          toast.error('Selecciona un corte de seguro.');
          return;
        }
        const built = buildInsuranceCutEmailTables(cut, { includeDetail: includeFullCutDetail, contractRates });
        if (actionType === 'insert' || actionType === 'copy') {
          if (actionType === 'insert') {
            const replaced = hydratePendingTemplateVariables(built.templateVariables, built.html);
            if (replaced) {
              if (built.subject) applyAutoSubjectIfAllowed(built.subject);
              toast.success('Plantilla completada y tabla del corte de seguro insertada en el correo.');
            } else {
              insertTableIntoMessage(built.html, built.subject);
            }
          } else {
            const cp = await copyRichTableToClipboard({ html: built.html });
            if (cp.ok) toast.success('Datos del corte de seguro copiados (listos para pegar en Excel o Correo).');
            else toast.error(cp.error);
          }
        } else {
          const file = await generateInsuranceCutAttachmentFile(cut, format, { contractRates });
          hydratePendingTemplateVariables(built.templateVariables);
          applyAutoSubjectIfAllowed(formatInsuranceCutEmailSubject(cut));
          appendGeneratedAttachment(file);
        }
      }
    } catch (err) {
      toast.error(err?.message || 'Error al procesar datos del sistema.');
    } finally {
      setBusySystemAction('');
    }
  };

  const handleAddFiles = useCallback(async (fileList) => {
    setIsModalDragging(false);
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;

    const currentSnapshot = [...attachments];
    const accepted = [];
    for (const file of incoming) {
      const check = validateClientFile(file, [...currentSnapshot, ...accepted], {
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
      const nextList = [...attachments, ...loaded];
      setAttachments(nextList);
      if (!replyTo && !forwardFrom) {
        const fileSubject = formatUploadedFilesEmailSubject(nextList);
        if (fileSubject) {
          applyAutoSubjectIfAllowed(fileSubject);
        }
      }
      toast.success(`${loaded.length} archivo(s) adjuntado(s).`);
    } catch (err) {
      toast.error(err.message);
    }
  }, [attachments, inlineImageBytes, maxFiles, maxTotalBytes, replyTo, forwardFrom, applyAutoSubjectIfAllowed]);

  if (!isOpen) return null;

  const senderIdentityLabel = emailConfig?.display_name && emailConfig?.email
    ? `${emailConfig.display_name} <${emailConfig.email}>`
    : (emailConfig?.email || currentUser?.email || currentUser?.username || 'Correo Corporativo');

  const composeModeTitle = forwardFrom
    ? 'Reenviar Correo'
    : (replyTo ? (replyAll ? 'Responder a Todos' : 'Responder Correo') : 'Nuevo Correo');

  const ccCount = splitRecipientTokens(cc).validEmails.length;
  const bccCount = splitRecipientTokens(bcc).validEmails.length;

  const handleManualSaveDraft = () => {
    const effTo = mergeRecipientEmail(to, pendingTo) || to;
    const effCc = mergeRecipientEmail(cc, pendingCc) || cc;
    const effBcc = mergeRecipientEmail(bcc, pendingBcc) || bcc;
    const res = saveEmailDraftDetailed(draftOwnerId, {
      to: effTo,
      cc: effCc,
      bcc: effBcc,
      subject,
      bodyHtml
    });
    if (res.ok) {
      setDraftSavedAt(res.updatedAt || new Date().toISOString());
      toast.success('Borrador guardado en este dispositivo.');
    } else if (res.reason === 'quota') {
      toast.error('Almacenamiento local lleno. Reduce imágenes incrustadas o limpia datos del navegador.');
    } else if (res.reason === 'empty') {
      toast('Escribe un destinatario, asunto o mensaje antes de guardar borrador.');
    } else {
      toast.error('No se pudo guardar el borrador en este navegador.');
    }
  };

  const handleDiscardDraft = () => {
    const base = defaultTemplateRef.current;
    clearEmailDraft(draftOwnerId);
    setRestoredDraftAt(null);
    setDraftSavedAt(null);
    setTo(base.to || '');
    setCc(base.cc || '');
    setBcc(base.bcc || '');
    setShowCcField(Boolean(String(base.cc || '').trim()));
    setShowBccField(Boolean(String(base.bcc || '').trim()));
    setSubject('');
    setSubjectIsAuto(true);
    setInitialHtml(base.bodyHtml || '');
    setBodyHtml(base.bodyHtml || '');
    setEditorResetKey((k) => k + 1);
    setActiveTemplateKey('');
    appliedTemplateSnapshotRef.current = null;
    setShowOverflowMenu(false);
    toast.success('Borrador descartado.');
  };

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
    handleAddFiles(dropped);
  };

  const handleAiAssist = async (mode) => {
    if (aiLoading || sending) return;
    if (mode === 'draft' && !aiPrompt.trim() && !subject.trim()) {
      toast.error('Describe brevemente qué correo deseas redactar en el Copiloto IA.');
      return;
    }
    if (mode === 'improve' && !htmlToPlainText(bodyHtml).trim() && !aiPrompt.trim()) {
      toast.error('Escribe primero un borrador en el cuerpo del correo para mejorarlo con IA.');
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
      if (data.subject) {
        setSubject(data.subject);
        setSubjectIsAuto(false);
      }
      if (data.bodyHtml) {
        const sigHtml = getEffectiveSignatureHtml();
        const sigPlain = htmlToPlainText(sigHtml).trim();
        const aiPlain = htmlToPlainText(data.bodyHtml).trim();
        const alreadyHasSig = Boolean(sigPlain && aiPlain.includes(sigPlain.slice(0, 30)));
        const nextHtml = sigHtml && !alreadyHasSig ? `${data.bodyHtml}${sigHtml}` : data.bodyHtml;
        setInitialHtml(nextHtml);
        setBodyHtml(nextHtml);
        setEditorResetKey((k) => k + 1);
      }
      toast.success(mode === 'draft' ? 'Borrador generado con Copiloto IA.' : 'Redacción mejorada con Copiloto IA.');
    } catch {
      toast.error('Error de conexión al consultar el Copiloto IA.');
    } finally {
      setAiLoading(false);
    }
  };

  const handleSubmit = async (e) => {
    e?.preventDefault?.();
    if (sending) return;
    if (busySystemAction) {
      toast.error('Espera a que termine de generarse el archivo del sistema antes de enviar.');
      return;
    }
    const onlineGuard = typeof ensureOnlineForSensitiveAction === 'function'
      ? ensureOnlineForSensitiveAction('enviar correo electrónico')
      : { allowed: true };
    if (
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      onDemandStatus?.isOnline === false ||
      onDemandStatus?.isPageAccessible === false ||
      !onlineGuard.allowed
    ) {
      const offlineMsg = onlineGuard.message || 'Sin conexión a internet o servidor no accesible. El envío de correos SMTP requiere conexión activa.';
      toast.error(offlineMsg);
      notifyEmailSendFailed({
        to: mergeRecipientEmail(to, pendingTo) || to,
        subject: subject.trim(),
        error: offlineMsg,
        userId: currentUser?.id,
        email: emailConfig?.email,
        enabled: emailConfig?.preferences?.pushNotifyFailed !== false,
        playSound: emailConfig?.preferences?.pushSoundEnabled !== false
      });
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

    if (!finalTo || !subject.trim()) {
      toast.error('Al menos un destinatario en "Para" y el asunto son obligatorios.');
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

    const plainTextPreview = htmlToPlainText(bodyHtml);
    const unresolvedTokens = Array.from(new Set([
      ...extractUnresolvedTemplateVariables(subject),
      ...extractUnresolvedTemplateVariables(plainTextPreview)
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
          entityType: 'email',
          attachments,
          saveToSent
        })
      });
      const data = await safeReadJson(res, 'No se pudo enviar el correo.');
      if (!res.ok || !data.success) {
        const errMsg = data.error || 'No se pudo enviar el correo.';
        toast.error(errMsg);
        notifyEmailSendFailed({
          to: finalTo,
          subject: subject.trim(),
          error: errMsg,
          userId: currentUser?.id,
          email: emailConfig?.email,
          historyId: data.historyId || '',
          enabled: emailConfig?.preferences?.pushNotifyFailed !== false,
          playSound: emailConfig?.preferences?.pushSoundEnabled !== false
        });
        fetchNotifications?.();
        return;
      }
      if (!replyTo && !forwardFrom) {
        clearEmailDraft(draftOwnerId);
        setRestoredDraftAt(null);
      }
      toast.success(data.savedToSent ? 'Correo enviado y guardado en Enviados.' : 'Correo enviado exitosamente.');
      onSent?.();
      onClose?.();
    } catch {
      const netErr = 'Error de conexión al enviar correo.';
      toast.error(netErr);
      notifyEmailSendFailed({
        to: finalTo,
        subject: subject.trim(),
        error: netErr,
        userId: currentUser?.id,
        email: emailConfig?.email,
        enabled: emailConfig?.preferences?.pushNotifyFailed !== false,
        playSound: emailConfig?.preferences?.pushSoundEnabled !== false
      });
    } finally {
      setSending(false);
    }
  };

  return createPortal(
    <div
      className="modal-overlay"
      onMouseDown={(e) => { backdropMouseDownRef.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        if (backdropMouseDownRef.current && e.target === e.currentTarget && !sending) {
          requestSafeClose();
        }
        backdropMouseDownRef.current = false;
      }}
      style={{ zIndex: 1300 }}
    >
      <div
        className={`modal-content modal-shell-flex email-compose-modal${isExpanded ? ' is-expanded' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="compose-email-title"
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
            <span>Suelta aquí tus archivos para adjuntarlos</span>
          </div>
        )}

        {/* Cabecera de acento estilo Constructia: ampliar, identidad remitente, enviar, guardar borrador, cerrar */}
        <div className="email-compose-accent-header">
          <div className="email-compose-header-left">
            <button
              type="button"
              className="email-compose-header-btn email-compose-expand-btn"
              onClick={() => setIsExpanded((prev) => !prev)}
              title={isExpanded ? 'Restaurar tamaño de ventana' : 'Ampliar ventana de redacción'}
              aria-label={isExpanded ? 'Restaurar tamaño de ventana' : 'Ampliar ventana de redacción'}
            >
              {isExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>

            <div className="email-compose-sender-pill" title={`${composeModeTitle} · Remitente: ${senderIdentityLabel}`}>
              <User size={15} style={{ flexShrink: 0 }} />
              <span id="compose-email-title">{senderIdentityLabel}</span>
            </div>
          </div>

          <div className="email-compose-header-actions">
            <button
              type="button"
              className="email-compose-header-btn"
              onClick={() => setShowAiPanel((prev) => !prev)}
              disabled={sending}
              title="Copiloto IA para redactar o mejorar correos"
              aria-label="Abrir Copiloto IA"
              style={showAiPanel ? { backgroundColor: 'rgba(255, 255, 255, 0.28)' } : undefined}
            >
              <Sparkles size={15} />
              <span className="email-action-label-sm">Copiloto IA</span>
            </button>

            <button
              type="button"
              className="email-compose-header-btn is-send"
              onClick={handleSubmit}
              disabled={sending || Boolean(busySystemAction)}
              title="Enviar correo (Ctrl+Enter)"
              aria-label="Enviar correo"
            >
              {sending ? <RefreshCw size={15} className="spin" /> : <Send size={15} />}
              <span className="email-action-label-sm">{sending ? 'Enviando...' : 'Enviar'}</span>
            </button>

            {!replyTo && !forwardFrom && (
              <button
                type="button"
                className="email-compose-header-btn"
                onClick={handleManualSaveDraft}
                disabled={sending}
                title="Guardar borrador ahora"
                aria-label="Guardar borrador"
              >
                <Save size={16} />
              </button>
            )}

            <button
              type="button"
              className="email-compose-header-btn"
              onClick={requestSafeClose}
              disabled={sending}
              title="Cerrar redacción"
              aria-label="Cerrar redacción"
            >
              <X size={17} />
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <div className="modal-scroll-body" style={{ padding: 0, display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            {/* Banner sutil de borrador recuperado */}
            {restoredDraftAt && !replyTo && !forwardFrom && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  flexWrap: 'wrap',
                  padding: '0.42rem 1.25rem',
                  backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.08)',
                  borderBottom: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.2)',
                  fontSize: '0.75rem'
                }}
              >
                <span>
                  Borrador recuperado automáticamente ({new Date(restoredDraftAt).toLocaleTimeString('es-SV', { hour: '2-digit', minute: '2-digit' })}).
                </span>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={handleDiscardDraft}
                  style={{ fontSize: '0.71rem', padding: '0.16rem 0.5rem', minHeight: '24px' }}
                >
                  Descartar
                </button>
              </div>
            )}

            {/* Campos subrayados limpios estilo Constructia: Para, CC, CCO, Asunto */}
            <div className="email-compose-fields-wrap">
              <EmailRecipientsInput
                id="compose-to"
                label="Para"
                required
                variant="underline"
                value={to}
                onChange={setTo}
                onPendingChange={setPendingTo}
                contacts={combinedContacts}
                disabled={sending}
                placeholder="Agregar destinatario..."
                rightAccessory={(
                  <div className="email-compose-cc-triggers" ref={overflowMenuRef} style={{ position: 'relative' }}>
                    <button
                      type="button"
                      className={`email-compose-mini-toggle${showCcField || ccCount > 0 ? ' is-active' : ''}`}
                      onClick={() => setShowCcField((prev) => !prev)}
                      title="Mostrar u ocultar campo Con Copia (CC)"
                    >
                      CC{ccCount > 0 ? ` (${ccCount})` : ''}
                    </button>
                    <button
                      type="button"
                      className={`email-compose-mini-toggle${showBccField || bccCount > 0 ? ' is-active' : ''}`}
                      onClick={() => setShowBccField((prev) => !prev)}
                      title="Mostrar u ocultar campo Copia Oculta (CCO)"
                    >
                      CCO{bccCount > 0 ? ` (${bccCount})` : ''}
                    </button>
                    <button
                      type="button"
                      className="rich-email-tool-btn"
                      onClick={() => setShowOverflowMenu((prev) => !prev)}
                      aria-label="Más opciones de redacción"
                      title="Más opciones"
                      style={{ width: '26px', height: '26px' }}
                    >
                      <MoreVertical size={15} />
                    </button>

                    {showOverflowMenu && (
                      <div className="email-compose-overflow-menu" role="menu">
                        {combinedContacts.length > 0 && (
                          <button
                            type="button"
                            className="email-compose-overflow-item"
                            onClick={() => {
                              setShowQuickContacts((prev) => !prev);
                              setShowOverflowMenu(false);
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
                              <Users size={14} /> Contactos rápidos
                            </span>
                            {showQuickContacts && <Check size={14} style={{ color: 'var(--color-primary)' }} />}
                          </button>
                        )}
                        <button
                          type="button"
                          className="email-compose-overflow-item"
                          onClick={() => {
                            setShowCcField((prev) => !prev);
                            setShowBccField((prev) => !prev);
                            setShowOverflowMenu(false);
                          }}
                        >
                          <span>Mostrar / ocultar CC y CCO</span>
                          {(showCcField || showBccField) && <Check size={14} style={{ color: 'var(--color-primary)' }} />}
                        </button>
                        <button
                          type="button"
                          className="email-compose-overflow-item"
                          onClick={() => setSaveToSent((prev) => !prev)}
                        >
                          <span>Guardar en Enviados (IMAP)</span>
                          {saveToSent && <Check size={14} style={{ color: 'var(--color-primary)' }} />}
                        </button>
                        {!replyTo && !forwardFrom && (
                          <button
                            type="button"
                            className="email-compose-overflow-item"
                            onClick={handleDiscardDraft}
                            style={{ color: 'var(--color-danger)' }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
                              <Trash2 size={14} /> Limpiar borrador
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              />

              {showQuickContacts && combinedContacts.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '0.35rem',
                    alignItems: 'center',
                    fontSize: '0.73rem',
                    padding: '0.45rem 0',
                    borderBottom: '1px solid var(--color-border)'
                  }}
                >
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
                  {combinedContacts.slice(0, 12).map((c) => (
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
                  id="compose-cc"
                  label="CC"
                  variant="underline"
                  value={cc}
                  onChange={setCc}
                  onPendingChange={setPendingCc}
                  contacts={combinedContacts}
                  disabled={sending}
                  placeholder="Agregar destinatario en copia..."
                />
              )}

              {showBccField && (
                <EmailRecipientsInput
                  id="compose-bcc"
                  label="CCO"
                  variant="underline"
                  value={bcc}
                  onChange={setBcc}
                  onPendingChange={setPendingBcc}
                  contacts={combinedContacts}
                  disabled={sending}
                  placeholder="Agregar copia oculta..."
                />
              )}

              <div className={`email-underline-row${subjectFocused ? ' is-focused' : ''}`} style={{ borderBottom: 'none' }}>
                <div className="email-underline-row-head">
                  <label className="email-underline-label" htmlFor="compose-subject">Asunto *</label>
                  {showSystemPicker && suggestedSystemSubject && subject !== suggestedSystemSubject && (
                    <button
                      type="button"
                      onClick={() => {
                        setSubject(suggestedSystemSubject);
                        setSubjectIsAuto(true);
                      }}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        color: 'var(--color-primary)',
                        fontSize: '0.72rem',
                        fontWeight: 600,
                        cursor: 'pointer'
                      }}
                    >
                      ↻ Usar asunto sugerido
                    </button>
                  )}
                </div>
                <input
                  id="compose-subject"
                  type="text"
                  className="email-underline-subject-input"
                  value={subject}
                  placeholder="Asunto del mensaje..."
                  onFocus={() => setSubjectFocused(true)}
                  onBlur={() => setSubjectFocused(false)}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSubject(val);
                    setSubjectIsAuto(val.trim() === '');
                  }}
                  required
                />
              </div>
            </div>

            {/* Barra de herramientas rápidas: Copiloto IA y Plantillas */}
            <div
              className="email-compose-quickbar"
              style={{
                flexShrink: 0,
                margin: '0 1.25rem 0.45rem',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.45rem'
              }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center', justifyContent: 'space-between' }}>
                {!replyTo && !forwardFrom ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' }}>
                    <select
                      aria-label="Insertar plantilla de correo"
                      className="form-select"
                      defaultValue=""
                      onChange={(e) => {
                        handleApplyDocumentTemplate(e.target.value);
                        e.target.value = '';
                      }}
                      disabled={sending || aiLoading || applyingTemplate}
                      style={{ width: 'auto', maxWidth: '100%', minHeight: '32px', padding: '0.25rem 0.65rem', fontSize: '0.76rem', marginBottom: 0 }}
                    >
                      <option value="">{applyingTemplate ? 'Cargando datos de plantilla...' : 'Insertar plantilla...'}</option>
                      {DOCUMENT_TEMPLATE_DEFS.map((t) => (
                        <option key={t.key} value={t.key}>{t.label}</option>
                      ))}
                    </select>
                    {activeTemplateKey && (
                      <button
                        type="button"
                        className="btn btn-outline"
                        onClick={() => handleApplyDocumentTemplate(activeTemplateKey, { preserveRecipients: true })}
                        disabled={sending || aiLoading || applyingTemplate}
                        title="Volver a llenar la plantilla con el registro actualmente seleccionado"
                        style={{ fontSize: '0.72rem', padding: '0.24rem 0.55rem', minHeight: '32px' }}
                      >
                        <RefreshCw size={12} className={applyingTemplate ? 'spin' : ''} /> Actualizar datos
                      </button>
                    )}
                  </div>
                ) : <span />}

                <button
                  type="button"
                  className={`btn ${showAiPanel ? 'btn-primary' : 'btn-outline'}`}
                  onClick={() => setShowAiPanel((prev) => !prev)}
                  disabled={sending}
                  style={{ fontSize: '0.76rem', padding: '0.28rem 0.7rem', minHeight: '32px' }}
                >
                  <Sparkles size={14} /> Copiloto IA {showAiPanel ? '▲' : '▼'}
                </button>
              </div>

              {showAiPanel && (
                <div
                  style={{
                    padding: '0.7rem 0.85rem',
                    borderRadius: 'var(--radius)',
                    border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.35)',
                    backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.5rem'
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
                      placeholder="Ej: Solicitar confirmación de recepción de corte diario del 11 al 25..."
                      disabled={aiLoading || sending}
                      style={{ flex: '1 1 220px', minWidth: 0, marginBottom: 0, fontSize: '0.8rem', minHeight: '34px' }}
                    />
                    <select
                      aria-label="Tono de redacción IA"
                      className="form-select"
                      value={aiTone}
                      onChange={(e) => setAiTone(e.target.value)}
                      disabled={aiLoading || sending}
                      style={{ width: 'auto', minHeight: '34px', fontSize: '0.78rem', marginBottom: 0, padding: '0.25rem 0.65rem' }}
                    >
                      <option value="ejecutivo">Tono ejecutivo</option>
                      <option value="formal">Tono formal</option>
                      <option value="cordial">Tono cordial</option>
                      <option value="breve">Tono breve</option>
                    </select>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => handleAiAssist('draft')}
                      disabled={aiLoading || sending}
                      style={{ fontSize: '0.76rem', padding: '0.3rem 0.72rem', minHeight: '32px' }}
                    >
                      {aiLoading ? <RefreshCw size={13} className="spin" /> : <Sparkles size={13} />}
                      {aiLoading ? 'Generando...' : 'Redactar con IA'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={() => handleAiAssist('improve')}
                      disabled={aiLoading || sending}
                      style={{ fontSize: '0.76rem', padding: '0.3rem 0.72rem', minHeight: '32px' }}
                    >
                      <Wand2 size={13} /> Mejorar borrador actual
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Selector integrado de Datos / Excel / PDF desde Movimientos y Cortes del sistema */}
            {hasAnySystemPickerSource && (
              <div className="email-system-picker-card" style={{
                flexShrink: 0,
                margin: '0 1.25rem 0.45rem',
                border: `1px solid ${showSystemPicker ? 'var(--color-primary)' : 'var(--color-border)'}`,
                borderRadius: 'var(--radius)',
                backgroundColor: 'var(--color-surface)'
              }}>
                <button
                  type="button"
                  onClick={() => setShowSystemPicker((prev) => !prev)}
                  aria-expanded={showSystemPicker}
                  style={{
                    width: '100%',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
                    padding: '0.48rem 0.75rem',
                    background: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)',
                    border: 'none',
                    borderRadius: showSystemPicker ? 'calc(var(--radius) - 1px) calc(var(--radius) - 1px) 0 0' : 'calc(var(--radius) - 1px)',
                    color: 'var(--color-text)',
                    cursor: 'pointer',
                    fontSize: '0.79rem',
                    fontWeight: 700,
                    textAlign: 'left',
                    flexWrap: 'wrap'
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', minWidth: 0 }}>
                    <Database size={14} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                    <span>Adjuntar o Insertar Movimientos / Cortes (Tabla, Excel, PDF)</span>
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.72rem', color: 'var(--color-primary)', flexShrink: 0 }}>
                    <span>{showSystemPicker ? 'Ocultar' : 'Seleccionar'}</span>
                    {showSystemPicker ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                  </span>
                </button>

                {showSystemPicker && (
                  <div
                    className="email-system-picker-body"
                    style={{
                      padding: '0.85rem',
                      borderTop: '1px solid var(--color-border)',
                      borderRadius: '0 0 calc(var(--radius) - 1px) calc(var(--radius) - 1px)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.7rem',
                      backgroundColor: 'var(--color-card)'
                    }}
                  >
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                        {canUseMovements && (
                          <button
                            type="button"
                            className={`btn ${pickerSource === 'movements' ? 'btn-primary' : 'btn-outline'}`}
                            onClick={() => setPickerSource('movements')}
                            style={{ fontSize: '0.76rem', padding: '0.32rem 0.65rem' }}
                          >
                            Movimientos ({movements.length})
                          </button>
                        )}
                        {canUseDailyCuts && (
                          <button
                            type="button"
                            className={`btn ${pickerSource === 'daily_cuts' ? 'btn-primary' : 'btn-outline'}`}
                            onClick={() => setPickerSource('daily_cuts')}
                            style={{ fontSize: '0.76rem', padding: '0.32rem 0.65rem' }}
                          >
                            Cortes Diarios ({dailyCuts.length})
                          </button>
                        )}
                        {canUseInsuranceCuts && (
                          <button
                            type="button"
                            className={`btn ${pickerSource === 'insurance_cuts' ? 'btn-primary' : 'btn-outline'}`}
                            onClick={() => setPickerSource('insurance_cuts')}
                            style={{ fontSize: '0.76rem', padding: '0.32rem 0.65rem' }}
                          >
                            Cortes de Seguro ({insuranceCuts.length})
                          </button>
                        )}
                      </div>

                      <button
                        type="button"
                        className="btn btn-outline"
                        disabled={Boolean(loadingSources[pickerSource])}
                        onClick={() => loadPickerSource(pickerSource, { force: true, silent: false })}
                        title="Recargar registros desde el servidor"
                        style={{ fontSize: '0.72rem', padding: '0.26rem 0.55rem', minHeight: '30px' }}
                      >
                        <RefreshCw size={13} className={loadingSources[pickerSource] ? 'spin' : ''} />
                        {loadingSources[pickerSource] ? 'Cargando...' : 'Actualizar'}
                      </button>
                    </div>

                    {pickerSource === 'movements' && (
                      <>
                        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
                          <button
                            type="button"
                            className={`btn ${movementMode === 'single' ? 'btn-primary' : 'btn-outline'}`}
                            onClick={() => setMovementMode('single')}
                            style={{ fontSize: '0.73rem', padding: '0.25rem 0.55rem' }}
                          >
                            Movimiento individual
                          </button>
                          <button
                            type="button"
                            className={`btn ${movementMode === 'range' ? 'btn-primary' : 'btn-outline'}`}
                            onClick={() => setMovementMode('range')}
                            style={{ fontSize: '0.73rem', padding: '0.25rem 0.55rem' }}
                          >
                            Listado por rango de fechas
                          </button>
                        </div>

                        {movementMode === 'single' ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '0.55rem' }}>
                              <input
                                type="text"
                                className="form-input"
                                placeholder="Filtrar contenedor, #doc, transporte o fecha..."
                                value={movementSearch}
                                onChange={(e) => setMovementSearch(e.target.value)}
                                style={{ marginBottom: 0, fontSize: '0.8rem' }}
                              />
                              <select
                                className="form-select"
                                aria-label="Seleccionar movimiento"
                                value={selectedMovementId}
                                onChange={(e) => setSelectedMovementId(e.target.value)}
                                disabled={loadingSources.movements && filteredSingleMovements.length === 0}
                                style={{ marginBottom: 0, fontSize: '0.8rem' }}
                              >
                                {loadingSources.movements && filteredSingleMovements.length === 0 ? (
                                  <option value="">Cargando movimientos...</option>
                                ) : filteredSingleMovements.length === 0 ? (
                                  <option value="">Sin movimientos coincidentes</option>
                                ) : (
                                  filteredSingleMovements.map((m) => (
                                    <option key={m.id} value={String(m.id)}>
                                      {formatDate(m.date)} · {m.type === 'out' ? 'SALIDA' : 'ENTRADA'} · {m.equipment || 'Sin equipo'} · #{m.refNumber || 'S/N'}
                                    </option>
                                  ))
                                )}
                              </select>
                            </div>
                            {selectedMovementObj && (
                              <div style={{ fontSize: '0.74rem', color: 'var(--color-text-light)', backgroundColor: 'var(--color-surface)', padding: '0.42rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border-subtle)' }}>
                                <strong>Seleccionado:</strong> {formatDate(selectedMovementObj.date)} · {selectedMovementObj.type === 'out' ? 'SALIDA' : 'ENTRADA'} · {selectedMovementObj.equipment || 'Sin contenedor'} · {selectedMovementObj.refType || 'Doc.'} #{selectedMovementObj.refNumber || 'S/N'} · {(selectedMovementObj.items || []).length} producto(s)
                              </div>
                            )}
                          </div>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))', gap: '0.55rem', alignItems: 'end' }}>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.72rem' }}>Desde</label>
                                <input type="date" className="form-input" value={movStartDate} onChange={(e) => setMovStartDate(e.target.value)} style={{ marginBottom: 0, fontSize: '0.8rem' }} />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.72rem' }}>Hasta</label>
                                <input type="date" className="form-input" value={movEndDate} onChange={(e) => setMovEndDate(e.target.value)} style={{ marginBottom: 0, fontSize: '0.8rem' }} />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.72rem' }}>Tipo</label>
                                <select className="form-select" value={movTypeFilter} onChange={(e) => setMovTypeFilter(e.target.value)} style={{ marginBottom: 0, fontSize: '0.8rem' }}>
                                  <option value="all">Todos ({rangeFilteredMovements.length})</option>
                                  <option value="in">Solo Entradas</option>
                                  <option value="out">Solo Salidas</option>
                                </select>
                              </div>
                            </div>
                            <div style={{ fontSize: '0.74rem', color: 'var(--color-text-light)' }}>
                              {rangeFilteredMovements.length} movimiento(s) en el rango seleccionado.
                            </div>
                          </div>
                        )}
                      </>
                    )}

                    {pickerSource === 'daily_cuts' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '0.55rem' }}>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="Filtrar corte diario por nombre o fecha..."
                            value={dailyCutSearch}
                            onChange={(e) => setDailyCutSearch(e.target.value)}
                            style={{ marginBottom: 0, fontSize: '0.8rem' }}
                          />
                          <select
                            className="form-select"
                            aria-label="Seleccionar corte diario"
                            value={selectedDailyCutId}
                            onChange={(e) => setSelectedDailyCutId(e.target.value)}
                            disabled={loadingSources.daily_cuts && filteredDailyCuts.length === 0}
                            style={{ marginBottom: 0, fontSize: '0.82rem' }}
                          >
                            {loadingSources.daily_cuts && filteredDailyCuts.length === 0 ? (
                              <option value="">Cargando cortes diarios...</option>
                            ) : filteredDailyCuts.length === 0 ? (
                              <option value="">No hay cortes diarios guardados</option>
                            ) : (
                              filteredDailyCuts.map((c) => (
                                <option key={c.id} value={String(c.id)}>
                                  {c.title || `Corte ${formatDate(c.startDate)} al ${formatDate(c.endDate)}`}
                                </option>
                              ))
                            )}
                          </select>
                        </div>
                        {selectedDailyCutObj && (() => {
                          const cutTotal = selectedDailyCutObj.totals?.totalGeneral
                            ?? selectedDailyCutObj.totals?.grandTotal
                            ?? selectedDailyCutObj.totalsData?.totalGeneral
                            ?? selectedDailyCutObj.totalsData?.grandTotal;
                          return (
                            <div style={{ fontSize: '0.74rem', color: 'var(--color-text-light)', backgroundColor: 'var(--color-surface)', padding: '0.42rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border-subtle)' }}>
                              <strong>Seleccionado:</strong> {selectedDailyCutObj.title || 'Corte'} · Período {formatDate(selectedDailyCutObj.startDate)} al {formatDate(selectedDailyCutObj.endDate)}
                              {cutTotal !== undefined && cutTotal !== null ? ` · Total $${formatCurrency(cutTotal)}` : ''}
                            </div>
                          );
                        })()}
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.76rem', cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={includeFullCutDetail}
                            onChange={(e) => setIncludeFullCutDetail(e.target.checked)}
                          />
                          Incluir tablas detalladas tipo Excel (Congelados, Preparados y Servicios) al insertar/copiar
                        </label>
                      </div>
                    )}

                    {pickerSource === 'insurance_cuts' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '0.55rem' }}>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="Filtrar corte de seguro por título o fecha..."
                            value={insuranceCutSearch}
                            onChange={(e) => setInsuranceCutSearch(e.target.value)}
                            style={{ marginBottom: 0, fontSize: '0.8rem' }}
                          />
                          <select
                            className="form-select"
                            aria-label="Seleccionar corte de seguro"
                            value={selectedInsuranceCutId}
                            onChange={(e) => setSelectedInsuranceCutId(e.target.value)}
                            disabled={loadingSources.insurance_cuts && filteredInsuranceCuts.length === 0}
                            style={{ marginBottom: 0, fontSize: '0.82rem' }}
                          >
                            {loadingSources.insurance_cuts && filteredInsuranceCuts.length === 0 ? (
                              <option value="">Cargando cortes de seguro...</option>
                            ) : filteredInsuranceCuts.length === 0 ? (
                              <option value="">No hay cortes de seguro guardados</option>
                            ) : (
                              filteredInsuranceCuts.map((c) => (
                                <option key={c.id} value={String(c.id)}>
                                  {c.title || `Corte de Seguro al ${formatDate(c.cutoffDate)}`}
                                </option>
                              ))
                            )}
                          </select>
                        </div>
                        {selectedInsuranceCutObj && (
                          <div style={{ fontSize: '0.74rem', color: 'var(--color-text-light)', backgroundColor: 'var(--color-surface)', padding: '0.42rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border-subtle)' }}>
                            <strong>Seleccionado:</strong> {selectedInsuranceCutObj.title || 'Corte de Seguro'} · Corte al {formatDate(selectedInsuranceCutObj.cutoffDate)}
                            {(selectedInsuranceCutObj.totals?.totalWithIva ?? selectedInsuranceCutObj.totalsData?.totalWithIva) !== undefined
                              ? ` · Prima c/IVA $${formatCurrency(selectedInsuranceCutObj.totals?.totalWithIva ?? selectedInsuranceCutObj.totalsData?.totalWithIva)}`
                              : ''}
                          </div>
                        )}
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.76rem', cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={includeFullCutDetail}
                            onChange={(e) => setIncludeFullCutDetail(e.target.checked)}
                          />
                          Incluir tabla detallada de productos asegurados al insertar/copiar
                        </label>
                      </div>
                    )}

                    <div className="email-system-picker-actions" style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', paddingTop: '0.2rem' }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={Boolean(busySystemAction) || Boolean(loadingSources[pickerSource])}
                        onClick={() => handleSystemAction('insert', 'table')}
                        style={{ fontSize: '0.76rem', padding: '0.34rem 0.7rem' }}
                      >
                        <Table2 size={14} /> Insertar Tabla en el Correo
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline"
                        disabled={Boolean(busySystemAction) || Boolean(loadingSources[pickerSource])}
                        onClick={() => handleSystemAction('copy', 'table')}
                        style={{ fontSize: '0.76rem', padding: '0.34rem 0.7rem' }}
                      >
                        <ClipboardCopy size={14} /> Copiar Datos (Excel)
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline"
                        disabled={Boolean(busySystemAction) || Boolean(loadingSources[pickerSource])}
                        onClick={() => handleSystemAction('attach', 'pdf')}
                        style={{ fontSize: '0.76rem', padding: '0.34rem 0.7rem' }}
                      >
                        {busySystemAction === 'attach:pdf' ? <RefreshCw size={14} className="spin" /> : <FileOutput size={14} style={{ color: '#ef4444' }} />}
                        Adjuntar PDF (.pdf)
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline"
                        disabled={Boolean(busySystemAction) || Boolean(loadingSources[pickerSource])}
                        onClick={() => handleSystemAction('attach', 'xlsx')}
                        style={{ fontSize: '0.76rem', padding: '0.34rem 0.7rem' }}
                      >
                        {busySystemAction === 'attach:xlsx' ? <RefreshCw size={14} className="spin" /> : <FileSpreadsheet size={14} style={{ color: '#10b981' }} />}
                        Adjuntar Excel (.xlsx)
                      </button>
                      {pickerSource !== 'insurance_cuts' && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={Boolean(busySystemAction) || Boolean(loadingSources[pickerSource])}
                          onClick={() => handleSystemAction('attach', 'word')}
                          style={{ fontSize: '0.76rem', padding: '0.34rem 0.7rem' }}
                        >
                          {busySystemAction === 'attach:word' ? <RefreshCw size={14} className="spin" /> : <FileText size={14} style={{ color: '#3b82f6' }} />}
                          Adjuntar Word (.doc)
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-outline email-show-mobile-only"
                        onClick={() => setShowSystemPicker(false)}
                        style={{ fontSize: '0.72rem', padding: '0.34rem 0.55rem' }}
                      >
                        <ChevronUp size={14} /> Ver mensaje
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="email-compose-editor-slot" style={{ flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: isExpanded ? '340px' : '240px' }}>
              <RichEmailEditor
                ref={editorApiRef}
                variant="minimal"
                initialHtml={initialHtml}
                resetKey={editorResetKey}
                onChange={setBodyHtml}
                onFilesAdded={handleAddFiles}
                onShortcutSend={handleSubmit}
                minHeight={isExpanded ? 320 : 230}
              />
            </div>

            {/* Bandeja compacta de adjuntos dentro del flujo desplazable para no comprimir el cuerpo en móvil */}
            <EmailAttachmentsBox
              ref={attachBoxRef}
              compact
              files={attachments}
              onAddFiles={handleAddFiles}
              onRemoveFile={(idx) => {
                const next = attachments.filter((_, i) => i !== idx);
                setAttachments(next);
                if (!replyTo && !forwardFrom && (subjectIsAuto || /^Envío de /i.test(subject.trim()))) {
                  if (next.length > 0 && /^Envío de /i.test(subject.trim())) {
                    const updatedFileSubj = formatUploadedFilesEmailSubject(next);
                    if (updatedFileSubj) setSubject(updatedFileSubj);
                  } else if (showSystemPicker && suggestedSystemSubject) {
                    setSubject(suggestedSystemSubject);
                  }
                }
              }}
              inlineImageBytes={inlineImageBytes}
              maxFiles={maxFiles}
              maxTotalBytes={maxTotalBytes}
            />
          </div>

          {/* Barra inferior limpia estilo Constructia: enviar + estado guardado + clip adjuntar */}
          <div className="email-compose-bottom-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'nowrap', minWidth: 0 }}>
              <button type="submit" className="btn btn-primary" disabled={sending} style={{ padding: '0.45rem 1.05rem', fontSize: '0.84rem' }}>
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
              {draftSavedAt && (
                <span className="email-hide-mobile" style={{ fontSize: '0.71rem', color: 'var(--color-success)', fontWeight: 600 }}>
                  Guardado {new Date(draftSavedAt).toLocaleTimeString('es-SV', { hour: '2-digit', minute: '2-digit' })}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexShrink: 0 }}>
              <button
                type="button"
                className="btn btn-outline email-hide-mobile"
                onClick={requestSafeClose}
                disabled={sending}
                style={{ fontSize: '0.78rem', padding: '0.38rem 0.72rem' }}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => attachBoxRef.current?.openPicker?.()}
                disabled={sending}
                title="Adjuntar archivos desde tu dispositivo (máx. 10 MB)"
                aria-label="Adjuntar archivos"
                style={{
                  fontSize: '0.78rem',
                  padding: '0.38rem 0.7rem',
                  color: attachments.length > 0 ? 'var(--color-primary)' : undefined,
                  borderColor: attachments.length > 0 ? 'var(--color-primary)' : undefined
                }}
              >
                <Paperclip size={16} />
                {attachments.length > 0 && <span>{attachments.length}</span>}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

export default ComposeEmailModal;
