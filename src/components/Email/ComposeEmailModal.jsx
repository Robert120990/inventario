import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import DOMPurify from 'dompurify';
import {
  Send, X, RefreshCw, Mail, FileSpreadsheet, FileOutput, FileText,
  ClipboardCopy, Database, ChevronDown, ChevronUp, Table2
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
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
  mergeRecipientEmail,
  resolveReplyRecipients,
  splitRecipientTokens,
  emailApiFetch,
  safeReadJson,
  formatEmailParty,
  resolveInlineCidImages,
  loadEmailDraft,
  saveEmailDraft,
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
  generateMovementsListAttachmentFile
} from '../../utils/emailSystemDataBuilders';
import { formatDate, formatCurrency } from '../../utils/formatUtils';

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
  forwardFrom = null,
  initialAttachments = EMPTY_ATTACHMENTS,
  signature = '',
  emailConfig = null
}) => {
  const {
    currentUser = null,
    movements = [],
    products = [],
    dailyCuts = [],
    insuranceCuts = [],
    users = [],
    settings = {},
    contractRates,
    fetchMovements,
    fetchDailyCuts,
    fetchDailyCutById,
    fetchInsuranceCuts,
    fetchInsuranceCutById,
    canView
  } = useInventory();

  const editorApiRef = useRef(null);
  const lastInitKeyRef = useRef(null);
  const fetchedSourcesRef = useRef({ movements: false, daily_cuts: false, insurance_cuts: false });
  const defaultTemplateRef = useRef({ to: '', cc: '', bcc: '', bodyHtml: '' });
  const draftOwnerId = currentUser?.id || 'anon';
  const [restoredDraftAt, setRestoredDraftAt] = useState(null);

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
    ? (canView('movements') || canView('summary') || canView('summary2') || movements.length > 0)
    : true;
  const canUseDailyCuts = typeof canView === 'function'
    ? (canView('summary2') || dailyCuts.length > 0)
    : true;
  const canUseInsuranceCuts = typeof canView === 'function'
    ? (canView('insurance') || insuranceCuts.length > 0)
    : true;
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
      return;
    }
    const initKey = `${forwardFrom?.uid || 'none'}::${replyTo?.uid || 'none'}::${replyAll ? '1' : '0'}::${draftOwnerId}`;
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
    setMovementSearch('');
    setDailyCutSearch('');
    setInsuranceCutSearch('');
    setRestoredDraftAt(null);

    let nextInitialHtml = '';
    let nextAttachments = [];

    if (forwardFrom) {
      const origSubj = forwardFrom.subject || '';
      setTo('');
      setCc(emailConfig?.default_cc || '');
      setBcc(emailConfig?.default_bcc || '');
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
        ? DOMPurify.sanitize(resolvedRawHtml, {
          FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
          FORBID_ATTR: ['onerror', 'onload', 'onclick']
        })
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
      setTo(resolvedReply.to);
      setCc(resolvedReply.cc);
      setBcc(emailConfig?.default_bcc || '');
      setSubject(/^re:/i.test(origSubj) ? origSubj : `Re: ${origSubj}`);
      setSubjectIsAuto(false);

      const quotedDate = replyTo.date ? new Date(replyTo.date).toLocaleString('es-SV') : '';
      const resolvedRawHtml = replyTo.html
        ? resolveInlineCidImages(String(replyTo.html), replyTo.attachments || [])
        : '';
      const quotedBody = resolvedRawHtml
        ? DOMPurify.sanitize(resolvedRawHtml, {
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
        setTo(savedDraft.to || emailConfig?.default_to || '');
        setCc(savedDraft.cc || emailConfig?.default_cc || '');
        setBcc(savedDraft.bcc || emailConfig?.default_bcc || '');
        setSubject(restoredSubj);
        setSubjectIsAuto(!restoredSubj.trim() || AUTO_SUBJECT_PATTERN.test(restoredSubj.trim()));
        nextInitialHtml = savedDraft.bodyHtml || defaultTemplateHtml;
        setRestoredDraftAt(savedDraft.updatedAt || new Date().toISOString());
      } else {
        setTo(emailConfig?.default_to || '');
        setCc(emailConfig?.default_cc || '');
        setBcc(emailConfig?.default_bcc || '');
        setSubject('');
        setSubjectIsAuto(true);
        nextInitialHtml = defaultTemplateHtml;
      }
    }
    setInitialHtml(nextInitialHtml);
    setBodyHtml(nextInitialHtml);
    setEditorResetKey((k) => k + 1);
    setAttachments(nextAttachments);
  }, [isOpen, replyTo, replyAll, forwardFrom, initialAttachments, maxFiles, signature, emailConfig, draftOwnerId]);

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
    if (!isOpen || !showSystemPicker || replyTo || forwardFrom) return;
    if (!suggestedSystemSubject) return;
    if (subjectIsAuto || !subject.trim() || AUTO_SUBJECT_PATTERN.test(subject.trim())) {
      if (subject !== suggestedSystemSubject) {
        setSubject(suggestedSystemSubject);
        setSubjectIsAuto(true);
      }
    }
  }, [isOpen, showSystemPicker, replyTo, forwardFrom, suggestedSystemSubject, subjectIsAuto, subject]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && !sending) onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, sending, onClose]);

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

  const resolveFullDailyCut = async (cutId) => {
    const base = dailyCuts.find((c) => String(c.id) === String(cutId));
    if (!base) return null;
    if (base.isSummaryOnly && typeof fetchDailyCutById === 'function') {
      const loaded = await fetchDailyCutById(base.id);
      return loaded || base;
    }
    return base;
  };

  const resolveFullInsuranceCut = async (cutId) => {
    const base = insuranceCuts.find((c) => String(c.id) === String(cutId));
    if (!base) return null;
    if ((!Array.isArray(base.rowsData) || base.rowsData.length === 0) && typeof fetchInsuranceCutById === 'function') {
      const loaded = await fetchInsuranceCutById(base.id);
      return loaded || base;
    }
    return base;
  };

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
              insertTableIntoMessage(built.html, built.subject);
            } else {
              const cp = await copyRichTableToClipboard({ html: built.html });
              if (cp.ok) toast.success('Datos del movimiento copiados (listos para pegar en Excel o Correo).');
              else toast.error(cp.error);
            }
          } else {
            const file = await generateSingleMovementAttachmentFile(mov, format, { products, settings, contractRates });
            const built = buildSingleMovementEmailTable(mov, { products, settings, contractRates });
            applyAutoSubjectIfAllowed(built.subject);
            appendGeneratedAttachment(file);
          }
        } else {
          if (rangeFilteredMovements.length === 0) {
            toast.error('No hay movimientos en el rango seleccionado.');
            return;
          }
          if (actionType === 'insert' || actionType === 'copy') {
            const built = buildMovementsListEmailTable(rangeFilteredMovements, {
              products,
              startDate: movStartDate,
              endDate: movEndDate,
              typeFilter: movTypeFilter
            });
            if (actionType === 'insert') {
              insertTableIntoMessage(built.html, built.subject);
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
        if (actionType === 'insert' || actionType === 'copy') {
          const built = buildDailyCutEmailTables(cut, { includeDetail: includeFullCutDetail, contractRates });
          if (actionType === 'insert') {
            insertTableIntoMessage(built.html, built.subject);
          } else {
            const cp = await copyRichTableToClipboard({ html: built.html });
            if (cp.ok) toast.success('Datos del corte copiados (listos para pegar en Excel o Correo).');
            else toast.error(cp.error);
          }
        } else {
          const file = await generateDailyCutAttachmentFile(cut, format, { contractRates });
          applyAutoSubjectIfAllowed(formatCutEmailSubject(cut));
          appendGeneratedAttachment(file);
        }
      } else if (pickerSource === 'insurance_cuts') {
        const cut = await resolveFullInsuranceCut(selectedInsuranceCutId);
        if (!cut) {
          toast.error('Selecciona un corte de seguro.');
          return;
        }
        if (actionType === 'insert' || actionType === 'copy') {
          const built = buildInsuranceCutEmailTables(cut, { includeDetail: includeFullCutDetail, contractRates });
          if (actionType === 'insert') {
            insertTableIntoMessage(built.html, built.subject);
          } else {
            const cp = await copyRichTableToClipboard({ html: built.html });
            if (cp.ok) toast.success('Datos del corte de seguro copiados (listos para pegar en Excel o Correo).');
            else toast.error(cp.error);
          }
        } else {
          const file = await generateInsuranceCutAttachmentFile(cut, format, { contractRates });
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

  const handleSubmit = async (e) => {
    e.preventDefault();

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
        toast.error(data.error || 'No se pudo enviar el correo.');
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
          maxWidth: '860px',
          width: '96%',
          maxHeight: '94vh',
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
              {forwardFrom ? 'Reenviar Correo' : (replyTo ? (replyAll ? 'Responder a Todos' : 'Responder Correo') : 'Redactar Nuevo Correo')}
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
            {restoredDraftAt && !replyTo && !forwardFrom && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  flexWrap: 'wrap',
                  padding: '0.45rem 0.75rem',
                  borderRadius: 'var(--radius)',
                  backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.08)',
                  border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.25)',
                  fontSize: '0.76rem'
                }}
              >
                <span>Borrador recuperado automáticamente ({new Date(restoredDraftAt).toLocaleTimeString('es-SV', { hour: '2-digit', minute: '2-digit' })}).</span>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => {
                    const base = defaultTemplateRef.current;
                    clearEmailDraft(draftOwnerId);
                    setRestoredDraftAt(null);
                    setTo(base.to || '');
                    setCc(base.cc || '');
                    setBcc(base.bcc || '');
                    setSubject('');
                    setSubjectIsAuto(true);
                    setInitialHtml(base.bodyHtml || '');
                    setBodyHtml(base.bodyHtml || '');
                    setEditorResetKey((k) => k + 1);
                    toast.success('Borrador descartado.');
                  }}
                  style={{ fontSize: '0.72rem', padding: '0.18rem 0.5rem', minHeight: '26px' }}
                >
                  Descartar borrador
                </button>
              </div>
            )}
            <EmailRecipientsInput
              id="compose-to"
              label="Para (uno o varios destinatarios)"
              required
              value={to}
              onChange={setTo}
              onPendingChange={setPendingTo}
              contacts={combinedContacts}
              disabled={sending}
              placeholder="Escribe o pega varios correos (Enter, coma o punto y coma)..."
            />

            {combinedContacts.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center', fontSize: '0.74rem' }}>
                <span style={{ color: 'var(--color-text-light)', fontWeight: 600 }}>Agregar rápido a:</span>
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
                {combinedContacts.slice(0, 12).map((c) => (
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
                id="compose-cc"
                label="CC (Con Copia a varios)"
                value={cc}
                onChange={setCc}
                onPendingChange={setPendingCc}
                contacts={combinedContacts}
                disabled={sending}
                placeholder="copia1@empresa.com, copia2@empresa.com..."
              />
              <EmailRecipientsInput
                id="compose-bcc"
                label="CCO (Copia Oculta)"
                value={bcc}
                onChange={setBcc}
                onPendingChange={setPendingBcc}
                contacts={combinedContacts}
                disabled={sending}
                placeholder="respaldo@empresa.com..."
              />
            </div>

            <div className="form-group" style={{ marginBottom: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.35rem' }}>
                <label className="form-label" htmlFor="compose-subject" style={{ marginBottom: 0 }}>Asunto *</label>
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
                      fontSize: '0.73rem',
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
                className="form-input"
                value={subject}
                onChange={(e) => {
                  const val = e.target.value;
                  setSubject(val);
                  setSubjectIsAuto(val.trim() === '');
                }}
                required
                style={{ marginBottom: 0 }}
              />
            </div>

            {/* Selector integrado de Datos / Excel / PDF desde Movimientos y Cortes del sistema */}
            {hasAnySystemPickerSource && (
              <div
                style={{
                  flexShrink: 0,
                  border: `1px solid ${showSystemPicker ? 'var(--color-primary)' : 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.35)'}`,
                  borderRadius: 'var(--radius)',
                  backgroundColor: 'var(--color-surface)'
                }}
              >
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
                    padding: '0.62rem 0.85rem',
                    background: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.07)',
                    border: 'none',
                    borderRadius: showSystemPicker ? 'calc(var(--radius) - 1px) calc(var(--radius) - 1px) 0 0' : 'calc(var(--radius) - 1px)',
                    color: 'var(--color-text)',
                    cursor: 'pointer',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    textAlign: 'left',
                    flexWrap: 'wrap'
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', minWidth: 0 }}>
                    <Database size={15} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                    <span>Adjuntar o Insertar Movimientos / Cortes (Tabla, Excel, PDF)</span>
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.73rem', color: 'var(--color-primary)', flexShrink: 0 }}>
                    <span>{showSystemPicker ? 'Ocultar' : 'Seleccionar'}</span>
                    {showSystemPicker ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                  </span>
                </button>

                {showSystemPicker && (
                  <div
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

                    <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', paddingTop: '0.2rem' }}>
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
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Mensaje</label>
              <RichEmailEditor
                ref={editorApiRef}
                initialHtml={initialHtml}
                resetKey={editorResetKey}
                onChange={setBodyHtml}
                onFilesAdded={handleAddFiles}
                minHeight={215}
              />
            </div>

            <EmailAttachmentsBox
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
