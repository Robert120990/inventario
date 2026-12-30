import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import DOMPurify from 'dompurify';
import {
  Mail, Inbox, Send, RefreshCw, Settings as SettingsIcon, Search,
  Star, Trash2, Paperclip, Download, Reply, ReplyAll, Forward, MailOpen, History,
  ArrowLeft, CheckCircle2, AlertCircle, Plus, UserCheck, Eye,
  Maximize2, Minimize2, ChevronLeft, ChevronRight, ChevronDown, ChevronUp,
  ArrowRightLeft, CheckSquare, Square, Filter, Pencil, FileText, ArrowUpDown, Check,
  Bell, BellRing, BellOff, Sparkles, X
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import { confirmAction } from '../Common/ConfirmDialog';
import {
  isOutgoingMailbox,
  formatMessageListSummary,
  formatEmailParty,
  emailApiFetch,
  safeReadJson,
  storeBoundedBytesCache,
  purgeBytesCacheForMessage,
  resolveInlineCidImages,
  uint8ArrayToBase64,
  getEmailAvatarMeta,
  formatRelativeEmailDate,
  sortEmailMessages,
  EMAIL_SORT_OPTIONS,
  getQuickMailboxTabs
} from '../../utils/emailSettingsUtils';
import {
  getDesktopNotificationsEnabled,
  getNotificationPermission,
  requestPushNotificationPermission,
  showSystemPushNotification,
  playEmailNotificationSound,
  notifyEmailConfigUpdated,
  triggerManualEmailPushCheck,
  loadEmailPushState,
  saveEmailPushState,
  buildIncomingEmailNotificationPayload,
  updateUnreadDesktopBadge
} from '../../utils/emailPushNotifications';
import {
  fetchEmailAttachmentBytes,
  triggerBrowserDownload
} from '../../utils/attachmentPreviewUtils';
import { sanitizeEmailHtmlWithDomPurify } from '../../utils/emailHtmlUtils';
import { parseEmailToMovementDraft } from '../../utils/emailToMovementParser';
import EmailConfigModal from './EmailConfigModal';
import EmailSettingsPanel from './EmailSettingsPanel';
import ComposeEmailModal from './ComposeEmailModal';
import EmailAttachmentPreviewModal from './EmailAttachmentPreviewModal';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const getAuthHeaders = (includeJson = true) => {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('inv_token') : null;
  return {
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
};

const ENTITY_LABELS = {
  daily_cut: 'Corte Diario',
  insurance_cut: 'Corte Seguro',
  summary: 'Resumen Actividad',
  movement: 'Nota Movimiento',
  movements_list: 'Listado Movimientos',
  email: 'Correo'
};

const formatDateShort = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  return d.toLocaleString('es-SV', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
};

const formatSize = (bytes) => {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};

const escapeHtmlText = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const EmailClient = ({ onPrefillMovement = null, initialIntent = null, onIntentConsumed = null }) => {
  const { currentUser, isAdmin, products = [], documentTypes = [], refreshModule, canCreate, canEdit, canDelete } = useInventory();
  const allowCompose = canCreate('email');
  const allowFlags = canEdit('email');
  const allowDelete = canDelete('email');
  const allowManageConfig = Boolean(isAdmin || allowCompose || allowFlags);
  const allowCreateMovement = canCreate('movements') && typeof onPrefillMovement === 'function';

  const [activeTab, setActiveTab] = useState('inbox'); // 'inbox' | 'history' | 'settings'
  const [pushPerm, setPushPerm] = useState(() => getNotificationPermission());
  const [hidePushBanner, setHidePushBanner] = useState(false);
  const [config, setConfig] = useState(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [showComposeModal, setShowComposeModal] = useState(false);
  const [replyTarget, setReplyTarget] = useState(null);
  const [replyAllMode, setReplyAllMode] = useState(false);
  const [replyPrefillText, setReplyPrefillText] = useState('');
  const [forwardTarget, setForwardTarget] = useState(null);
  const [forwardAttachments, setForwardAttachments] = useState([]);
  const [preparingForward, setPreparingForward] = useState(false);

  // Copiloto IA en lector de correos
  const [aiReadingMode, setAiReadingMode] = useState('');
  const [aiSummary, setAiSummary] = useState(null);
  const [aiReplies, setAiReplies] = useState([]);

  const [mailboxes, setMailboxes] = useState([]);
  const [selectedFolder, setSelectedFolder] = useState('INBOX');
  const [messages, setMessages] = useState([]);
  const [totalInFolder, setTotalInFolder] = useState(0);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingMoreMessages, setLoadingMoreMessages] = useState(false);
  const [inboxError, setInboxError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [serverSearchActive, setServerSearchActive] = useState('');
  const [quickFilter, setQuickFilter] = useState('all'); // 'all' | 'unread' | 'attachments' | 'flagged'
  const [sortBy, setSortBy] = useState('date_desc');
  const [selectedBulkUids, setSelectedBulkUids] = useState([]);
  const [bulkBusy, setBulkBusy] = useState(false);

  const [selectedUid, setSelectedUid] = useState(null);
  const [selectedDetailFolder, setSelectedDetailFolder] = useState(null);
  const [selectedDetail, setSelectedDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [isFullscreenReader, setIsFullscreenReader] = useState(false);
  const [showAllRecipients, setShowAllRecipients] = useState(false);

  const folderReqSeqRef = useRef(0);
  const detailReqSeqRef = useRef(0);
  const flagBusyRef = useRef(new Set());
  const kbdNavTimerRef = useRef(null);
  const attachmentBytesCacheRef = useRef(new Map());
  const readerPaneRef = useRef(null);
  const loadMessagesRef = useRef(null);
  const inboxLimitRef = useRef(30);
  const serverSearchRef = useRef('');
  const quickFilterRef = useRef('all');
  const configRef = useRef(null);

  useEffect(() => {
    configRef.current = config;
    inboxLimitRef.current = Number(config?.preferences?.inboxLimit || 30);
  }, [config]);

  useEffect(() => {
    serverSearchRef.current = serverSearchActive;
  }, [serverSearchActive]);

  useEffect(() => {
    quickFilterRef.current = quickFilter;
  }, [quickFilter]);

  const [previewAttachmentIdx, setPreviewAttachmentIdx] = useState(null);
  const [downloadingAttIdx, setDownloadingAttIdx] = useState(null);

  const [history, setHistory] = useState([]);
  const [historyScope, setHistoryScope] = useState('mine');
  const [loadingHistory, setLoadingHistory] = useState(false);

  const isOutgoingFolder = useMemo(
    () => isOutgoingMailbox(selectedFolder, mailboxes, config?.preferences?.sentFolder),
    [selectedFolder, mailboxes, config?.preferences?.sentFolder]
  );

  const assignedEmailDisplay = config?.email || config?.assigned_email || currentUser?.email || '';

  const loadConfig = useCallback(async () => {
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

  const loadMailboxes = useCallback(async () => {
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/mailboxes`);
      if (!res.ok) return;
      const data = await safeReadJson(res);
      const list = Array.isArray(data.mailboxes) ? data.mailboxes : [];
      setMailboxes(list);
      const inboxBox = list.find((mb) => mb?.specialUse === '\\Inbox' || /^inbox$/i.test(String(mb?.path || '')));
      if (inboxBox && typeof inboxBox.unseen === 'number') {
        updateUnreadDesktopBadge(inboxBox.unseen);
      }
    } catch {
      // noop
    }
  }, []);

  const adjustMailboxUnseen = useCallback((folderPath, delta) => {
    if (!folderPath || !delta) return;
    const targetLower = String(folderPath).toLowerCase();
    setMailboxes((prev) => {
      const next = prev.map((mb) => (
        String(mb?.path || '').toLowerCase() === targetLower
          ? { ...mb, unseen: Math.max(0, Number(mb.unseen || 0) + delta) }
          : mb
      ));
      const inboxBox = next.find((mb) => mb?.specialUse === '\\Inbox' || /^inbox$/i.test(String(mb?.path || '')));
      if (inboxBox && typeof inboxBox.unseen === 'number') {
        updateUnreadDesktopBadge(inboxBox.unseen);
      }
      return next;
    });
  }, []);

  const currentUserId = currentUser?.id || null;

  const loadMessages = useCallback(async (folder = 'INBOX', limitOverride, opts = {}) => {
    const reqId = ++folderReqSeqRef.current;
    const limit = Math.min(Math.max(Number(limitOverride || inboxLimitRef.current || 30), 10), 50);
    const offset = Math.max(Number(opts.offset || 0), 0);
    const append = Boolean(opts.append);
    const serverSearch = String(opts.search !== undefined ? opts.search : serverSearchRef.current).trim();
    const filterMode = opts.filter !== undefined ? opts.filter : quickFilterRef.current;
    const unreadOnly = filterMode === 'unread';
    const flaggedOnly = filterMode === 'flagged';

    if (append) {
      setLoadingMoreMessages(true);
    } else {
      setLoadingMessages(true);
      setInboxError('');
      setSelectedBulkUids([]);
    }

    try {
      const qs = new URLSearchParams({
        folder,
        limit: String(limit),
        offset: String(offset)
      });
      if (serverSearch) qs.set('search', serverSearch);
      if (unreadOnly) qs.set('unreadOnly', 'true');
      if (flaggedOnly) qs.set('flaggedOnly', 'true');

      const res = await emailApiFetch(`${API_BASE_URL}/api/email/messages?${qs.toString()}`);
      const data = await safeReadJson(res, 'Error al cargar mensajes IMAP.');
      if (reqId !== folderReqSeqRef.current) return;
      if (!res.ok) {
        const errMsg = data.error || 'Error al cargar mensajes IMAP.';
        toast.error(errMsg);
        if (!append) {
          setInboxError(errMsg);
          setMessages([]);
          setTotalInFolder(0);
          setHasMoreMessages(false);
          setNextOffset(0);
        }
        return;
      }

      setInboxError('');
      const incoming = Array.isArray(data.messages) ? data.messages : [];
      if (append) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.uid));
          const uniqueIncoming = incoming.filter((m) => !seen.has(m.uid));
          return [...prev, ...uniqueIncoming];
        });
      } else {
        setMessages(incoming);
        // Sincronizar línea base y disparar notificación de escritorio inmediata si al recargar INBOX entraron correos nuevos
        if (
          String(folder || '').toUpperCase() === 'INBOX'
          && !serverSearch
          && filterMode === 'all'
          && incoming.length > 0
          && configRef.current?.email
          && currentUserId
        ) {
          const mailAddr = configRef.current.email;
          const prefs = configRef.current.preferences || {};
          const prevState = loadEmailPushState(currentUserId, mailAddr);
          const maxUid = incoming.reduce((mx, m) => Math.max(mx, Number(m?.uid || 0)), 0);
          if (prevState.lastSeenUid > 0 && maxUid > prevState.lastSeenUid) {
            const notifiedSet = new Set(prevState.notifiedUids.map((u) => Number(u)));
            const freshUnread = incoming.filter(
              (m) => Number(m?.uid || 0) > prevState.lastSeenUid && !m.isSeen && !notifiedSet.has(Number(m.uid))
            );
            saveEmailPushState(currentUserId, mailAddr, {
              lastSeenUid: maxUid,
              notifiedUids: [...prevState.notifiedUids, ...freshUnread.map((m) => Number(m.uid))],
              lastPollAt: Date.now()
            });
            if (freshUnread.length > 0 && prefs.pushNotifyIncoming !== false) {
              const payload = buildIncomingEmailNotificationPayload(freshUnread, mailAddr);
              if (payload) {
                if (getNotificationPermission() === 'granted' && getDesktopNotificationsEnabled()) {
                  showSystemPushNotification({
                    ...payload,
                    playSound: prefs.pushSoundEnabled !== false,
                    soundKind: 'incoming'
                  });
                } else if (prefs.pushSoundEnabled !== false) {
                  playEmailNotificationSound('incoming');
                }
              }
            }
          } else if (prevState.lastSeenUid === 0 && maxUid > 0) {
            saveEmailPushState(currentUserId, mailAddr, { lastSeenUid: maxUid });
          }
        }
      }
      setTotalInFolder(Number(data.total ?? incoming.length));
      setHasMoreMessages(Boolean(data.hasMore));
      setNextOffset(Number(data.nextOffset ?? (offset + incoming.length)));
    } catch {
      if (reqId === folderReqSeqRef.current) {
        const errMsg = 'Error de conexión al leer correos IMAP. Verifica tu red o credenciales.';
        toast.error(errMsg);
        if (!append) setInboxError(errMsg);
      }
    } finally {
      if (reqId === folderReqSeqRef.current) {
        setLoadingMessages(false);
        setLoadingMoreMessages(false);
      }
    }
  }, [currentUserId]);

  useEffect(() => {
    loadMessagesRef.current = loadMessages;
  }, [loadMessages]);

  const loadHistory = useCallback(async (scope = 'mine') => {
    setLoadingHistory(true);
    try {
      const res = await emailApiFetch(
        `${API_BASE_URL}/api/email/history?limit=100&scope=${encodeURIComponent(scope)}`
      );
      const data = await safeReadJson(res, 'No se pudo cargar el historial de envíos.');
      if (!res.ok) {
        toast.error(data.error || 'No se pudo cargar el historial de envíos.');
        return;
      }
      setHistory(Array.isArray(data.history) ? data.history : []);
    } catch {
      toast.error('Error de red al consultar historial de envíos.');
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    const cacheMap = attachmentBytesCacheRef.current;
    cacheMap.clear();
    return () => {
      cacheMap.clear();
    };
  }, [currentUser?.id]);

  useEffect(() => {
    let active = true;
    loadConfig().then((cfg) => {
      if (!active || !cfg?.isConfigured) return;
      loadMailboxes();
      loadMessagesRef.current?.('INBOX', cfg?.preferences?.inboxLimit, { offset: 0, append: false, search: '', filter: 'all' });
    });
    return () => { active = false; };
  }, [loadConfig, loadMailboxes, currentUser?.id]);

  useEffect(() => {
    const minutes = Number(config?.preferences?.autoRefreshMinutes || 0);
    if (activeTab !== 'inbox' || !config?.isConfigured || !minutes) return undefined;
    const timer = setInterval(() => {
      loadMessages(selectedFolder, config?.preferences?.inboxLimit);
    }, minutes * 60 * 1000);
    return () => clearInterval(timer);
  }, [activeTab, config?.isConfigured, config?.preferences?.autoRefreshMinutes, config?.preferences?.inboxLimit, selectedFolder, loadMessages]);

  useEffect(() => {
    if (activeTab === 'history') {
      loadHistory(historyScope);
    }
  }, [activeTab, historyScope, loadHistory]);

  // Sincronizar estado de permiso de notificaciones de escritorio entre pantallas y cambios en el navegador
  useEffect(() => {
    const syncPerm = () => setPushPerm(getNotificationPermission());
    window.addEventListener('email:push-permission-changed', syncPerm);
    window.addEventListener('focus', syncPerm);
    return () => {
      window.removeEventListener('email:push-permission-changed', syncPerm);
      window.removeEventListener('focus', syncPerm);
    };
  }, []);

  // Refrescar bandeja automáticamente cuando el monitor push detecta correos nuevos
  useEffect(() => {
    const handleNewMailEvent = () => {
      if (activeTab === 'inbox' && config?.isConfigured && !serverSearchRef.current) {
        loadMailboxes();
        if (String(selectedFolder || '').toUpperCase() === 'INBOX') {
          loadMessagesRef.current?.('INBOX', undefined, {
            offset: 0,
            append: false,
            search: '',
            filter: quickFilterRef.current
          });
        }
      }
    };
    window.addEventListener('email:new-messages', handleNewMailEvent);
    return () => window.removeEventListener('email:new-messages', handleNewMailEvent);
  }, [activeTab, config?.isConfigured, selectedFolder, loadMailboxes]);

  const handleTogglePushButton = async () => {
    const current = getNotificationPermission();
    setPushPerm(current);
    if (current === 'unsupported') {
      toast.error('Este navegador no soporta notificaciones de escritorio.');
      return;
    }
    if (current === 'denied') {
      toast.error('Notificaciones bloqueadas en el navegador. Haz clic en el icono de candado junto a la URL y permite Notificaciones.');
      return;
    }
    if (current === 'granted') {
      const shown = await showSystemPushNotification({
        title: 'Notificaciones de Escritorio activas',
        body: 'Recibirás avisos en tu escritorio al llegar nuevos correos o cuando un envío falle.',
        tag: `inv-email-desktop-test-${Date.now()}`,
        data: { view: 'email', tab: 'inbox' },
        playSound: config?.preferences?.pushSoundEnabled !== false,
        soundKind: 'incoming'
      });
      triggerManualEmailPushCheck();
      if (shown.shown) {
        toast.success('Aviso de prueba enviado al escritorio. Si no ves el globo, verifica que "No molestar" de Windows esté desactivado.');
      } else {
        toast.error('El sistema operativo o navegador no permitió mostrar la notificación de escritorio.');
      }
      return;
    }
    const res = await requestPushNotificationPermission();
    setPushPerm(res.permission);
    if (res.permission === 'granted') {
      setHidePushBanner(true);
      toast.success('Notificaciones de escritorio activadas para correos recibidos y no enviados.');
      notifyEmailConfigUpdated();
      await showSystemPushNotification({
        title: 'Notificaciones de Escritorio activadas',
        body: 'Te avisaremos en tu escritorio al recibir correos nuevos o si un envío falla.',
        tag: 'inv-email-desktop-enabled',
        data: { view: 'email', tab: 'inbox' },
        playSound: true,
        soundKind: 'incoming'
      });
    } else if (res.permission === 'denied') {
      toast.error('Permiso denegado. Puedes cambiarlo desde el candado de la barra de direcciones.');
    }
  };

  const closeSelectedMessage = useCallback(() => {
    detailReqSeqRef.current += 1;
    setSelectedUid(null);
    setSelectedDetailFolder(null);
    setSelectedDetail(null);
    setDetailError('');
    setLoadingDetail(false);
    setIsFullscreenReader(false);
    setShowAllRecipients(false);
    setAiReadingMode('');
    setAiSummary(null);
    setAiReplies([]);
  }, []);

  const handleOpenMessage = useCallback(async (msg, folderOverride = null, openOpts = {}) => {
    if (!msg) return;
    if (kbdNavTimerRef.current) {
      clearTimeout(kbdNavTimerRef.current);
      kbdNavTimerRef.current = null;
    }
    const reqId = ++detailReqSeqRef.current;
    const folderAtClick = folderOverride || selectedFolder;
    setSelectedUid(msg.uid);
    setSelectedDetailFolder(folderAtClick);
    setSelectedDetail(null);
    setDetailError('');
    setShowAllRecipients(false);
    setAiReadingMode('');
    setAiSummary(null);
    setAiReplies([]);
    setLoadingDetail(true);

    if (typeof window !== 'undefined' && window.innerWidth <= 900) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      requestAnimationFrame(() => {
        readerPaneRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      });
    }

    try {
      const res = await emailApiFetch(
        `${API_BASE_URL}/api/email/messages/${encodeURIComponent(msg.uid)}?folder=${encodeURIComponent(folderAtClick)}`
      );
      const data = await safeReadJson(res, 'No se pudo abrir el mensaje.');
      if (reqId !== detailReqSeqRef.current) return;
      if (!res.ok || !data.message) {
        const errMsg = data.error || 'No se pudo abrir el mensaje.';
        setDetailError(errMsg);
        toast.error(errMsg);
        return;
      }
      setSelectedDetail(data.message);
      const wasUnread = !msg.isSeen;
      setMessages((prev) => prev.map((m) => (m.uid === msg.uid ? { ...m, isSeen: true } : m)));
      if (openOpts.skipOptimisticUnseen) {
        loadMailboxes();
      } else if (wasUnread) {
        adjustMailboxUnseen(folderAtClick, -1);
      }
    } catch {
      if (reqId === detailReqSeqRef.current) {
        const errMsg = 'Error de conexión al abrir el correo.';
        setDetailError(errMsg);
        toast.error(errMsg);
      }
    } finally {
      if (reqId === detailReqSeqRef.current) {
        setLoadingDetail(false);
      }
    }
  }, [selectedFolder, adjustMailboxUnseen, loadMailboxes]);

  // Responder a clics sobre notificaciones push (abrir Bandeja IMAP, mensaje específico o Historial de Envíos)
  useEffect(() => {
    if (!initialIntent) return;
    if (initialIntent.tab === 'history') {
      setActiveTab('history');
      loadHistory(historyScope);
      onIntentConsumed?.();
      return;
    }
    if (loadingConfig) return;
    setActiveTab('inbox');
    if (config?.isConfigured) {
      setSelectedFolder('INBOX');
      loadMailboxes();
      loadMessagesRef.current?.('INBOX', undefined, { offset: 0, append: false, search: '', filter: 'all' });
      const parsedUid = Number.parseInt(String(initialIntent.uid || ''), 10);
      if (Number.isInteger(parsedUid) && parsedUid > 0) {
        handleOpenMessage({ uid: parsedUid, isSeen: false }, 'INBOX', { skipOptimisticUnseen: true });
      }
    }
    onIntentConsumed?.();
  }, [initialIntent, loadingConfig, historyScope, config?.isConfigured, loadHistory, loadMailboxes, handleOpenMessage, onIntentConsumed]);

  const handleToggleFlag = async (msg, flag) => {
    if (!allowFlags || !msg) return;
    const lockKey = `${selectedFolder}:${msg.uid}:${flag}`;
    if (flagBusyRef.current.has(lockKey)) return;
    flagBusyRef.current.add(lockKey);

    const isCurrentlySet = flag === '\\Flagged' ? msg.isFlagged : msg.isSeen;
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/messages/${encodeURIComponent(msg.uid)}/flags`, {
        method: 'PUT',
        includeJson: true,
        body: JSON.stringify({
          folder: selectedFolder,
          flag,
          add: !isCurrentlySet
        })
      });
      if (!res.ok) {
        const d = await safeReadJson(res, 'No se pudo actualizar el estado del correo.');
        toast.error(d.error || 'No se pudo actualizar el estado del correo.');
        return;
      }
      setMessages((prev) => prev.map((m) => (
        m.uid === msg.uid
          ? { ...m, [flag === '\\Flagged' ? 'isFlagged' : 'isSeen']: !isCurrentlySet }
          : m
      )));
      if (flag === '\\Seen') {
        adjustMailboxUnseen(selectedFolder, isCurrentlySet ? 1 : -1);
      }
    } catch {
      toast.error('Error al actualizar estado del correo.');
    } finally {
      flagBusyRef.current.delete(lockKey);
    }
  };

  const handleDeleteMessage = async (uid) => {
    if (!allowDelete) return;
    const ok = await confirmAction({
      title: 'Eliminar correo',
      message: '¿Deseas mover este correo a la papelera o eliminarlo de esta carpeta?',
      confirmLabel: 'Eliminar',
      cancelLabel: 'Cancelar',
      variant: 'danger'
    });
    if (!ok) return;

    const targetMsg = messages.find((m) => m.uid === uid);
    try {
      const res = await emailApiFetch(
        `${API_BASE_URL}/api/email/messages/${encodeURIComponent(uid)}?folder=${encodeURIComponent(selectedFolder)}`,
        { method: 'DELETE' }
      );
      if (!res.ok) {
        const d = await safeReadJson(res, 'No se pudo eliminar el correo.');
        toast.error(d.error || 'No se pudo eliminar el correo.');
        return;
      }
      purgeBytesCacheForMessage(attachmentBytesCacheRef.current, selectedFolder, uid);
      toast.success('Correo eliminado.');
      setMessages((prev) => prev.filter((m) => m.uid !== uid));
      setSelectedBulkUids((prev) => prev.filter((id) => id !== uid));
      if (targetMsg && !targetMsg.isSeen) {
        adjustMailboxUnseen(selectedFolder, -1);
      }
      if (selectedUid === uid) {
        closeSelectedMessage();
        setPreviewAttachmentIdx(null);
      }
    } catch {
      toast.error('Error al eliminar el correo.');
    }
  };

  const handleDownloadAttachment = async (att, idx = 0) => {
    if (!att) return;
    const effectiveIdx = Number.isInteger(Number(att.index)) ? Number(att.index) : idx;
    const cacheKey = `${selectedDetailFolder || selectedFolder}::${selectedUid || 'local'}::${effectiveIdx}::${att.filename || ''}`;

    if (attachmentBytesCacheRef.current.has(cacheKey)) {
      const cachedBytes = attachmentBytesCacheRef.current.get(cacheKey);
      storeBoundedBytesCache(attachmentBytesCacheRef.current, cacheKey, cachedBytes);
      triggerBrowserDownload(
        cachedBytes,
        att.filename || 'adjunto',
        att.contentType
      );
      toast.success(`Descargando "${att.filename || 'adjunto'}"`);
      return;
    }

    setDownloadingAttIdx(effectiveIdx);
    try {
      const fetched = await fetchEmailAttachmentBytes({
        apiBaseUrl: API_BASE_URL,
        authHeaders: getAuthHeaders(false),
        folder: selectedDetailFolder || selectedFolder,
        uid: selectedUid,
        attachment: att,
        attachmentIndex: effectiveIdx
      });
      storeBoundedBytesCache(attachmentBytesCacheRef.current, cacheKey, fetched.bytes);
      triggerBrowserDownload(fetched.bytes, fetched.filename, fetched.contentType);
      toast.success(`Descargado: ${fetched.filename}`);
    } catch (err) {
      toast.error(err?.message || 'No se pudo descargar el archivo adjunto.');
    } finally {
      setDownloadingAttIdx(null);
    }
  };

  const handleForwardMessage = async () => {
    if (!selectedDetail || !allowCompose) return;
    setPreparingForward(true);
    try {
      const maxFiles = Math.min(Number(config?.globalSettings?.maxAttachmentsCount || 10), 10);
      const maxBytes = Math.min(Number(config?.globalSettings?.maxAttachmentMb || 10), 10) * 1024 * 1024;
      const collected = [];
      let totalBytes = 0;
      let skippedCount = 0;

      for (let i = 0; i < (selectedDetail.attachments || []).length; i += 1) {
        const att = selectedDetail.attachments[i];
        // Omitir imágenes inline CID porque ya se conservan dentro del HTML reenviado
        if (att.contentId && /^image\//i.test(att.contentType || '')) continue;
        if (collected.length >= maxFiles) {
          skippedCount += 1;
          continue;
        }
        const estimatedSize = Number(att.size || 0);
        if (estimatedSize > 0 && totalBytes + estimatedSize > maxBytes) {
          skippedCount += 1;
          continue;
        }
        if (att.contentBase64) {
          totalBytes += estimatedSize;
          collected.push({
            filename: att.filename,
            contentType: att.contentType || 'application/octet-stream',
            contentBase64: att.contentBase64,
            size: estimatedSize
          });
        } else {
          try {
            const effIdx = Number.isInteger(Number(att.index)) ? Number(att.index) : i;
            const fetched = await fetchEmailAttachmentBytes({
              apiBaseUrl: API_BASE_URL,
              authHeaders: getAuthHeaders(false),
              folder: selectedDetailFolder || selectedFolder,
              uid: selectedUid,
              attachment: att,
              attachmentIndex: effIdx
            });
            if (totalBytes + fetched.bytes.byteLength <= maxBytes) {
              totalBytes += fetched.bytes.byteLength;
              collected.push({
                filename: fetched.filename,
                contentType: fetched.contentType || 'application/octet-stream',
                contentBase64: uint8ArrayToBase64(fetched.bytes),
                size: fetched.bytes.byteLength
              });
            } else {
              skippedCount += 1;
            }
          } catch {
            skippedCount += 1;
          }
        }
      }

      if (skippedCount > 0) {
        toast(`Se omitieron ${skippedCount} adjunto(s) por límite de tamaño de envío.`, { icon: '⚠️' });
      }
      setReplyTarget(null);
      setReplyAllMode(false);
      setReplyPrefillText('');
      setForwardTarget(selectedDetail);
      setForwardAttachments(collected);
      setShowComposeModal(true);
    } finally {
      setPreparingForward(false);
    }
  };

  const handlePrefillMovementFromEmail = () => {
    if (!selectedDetail || !allowCreateMovement) return;
    const parsed = parseEmailToMovementDraft(selectedDetail, products, documentTypes);
    onPrefillMovement(parsed.draft, parsed.stats);
  };

  const handleAiRead = async (mode) => {
    if (!selectedDetail || aiReadingMode) return;
    const reqAtStart = detailReqSeqRef.current;
    setAiReadingMode(mode);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/ai/assist`, {
        method: 'POST',
        includeJson: true,
        body: JSON.stringify({
          mode,
          subject: selectedDetail.subject || '',
          from: (selectedDetail.from || []).map((f) => formatEmailParty(f)).filter(Boolean).join(', '),
          to: (selectedDetail.to || []).map((t) => formatEmailParty(t)).filter(Boolean).join(', '),
          body: selectedDetail.html || selectedDetail.text || ''
        })
      });
      const data = await safeReadJson(res, 'No se pudo consultar el Copiloto IA.');
      if (reqAtStart !== detailReqSeqRef.current) return;
      if (!res.ok || !data.success) {
        toast.error(data.error || 'No se pudo procesar el correo con IA.');
        return;
      }
      if (mode === 'summarize') {
        setAiSummary(data);
      } else {
        const list = Array.isArray(data.suggestions) ? data.suggestions : [];
        setAiReplies(list);
        if (list.length === 0) {
          toast('La IA no devolvió sugerencias de respuesta para este mensaje.');
        }
      }
    } catch {
      if (reqAtStart === detailReqSeqRef.current) {
        toast.error('Error de conexión al consultar el Copiloto IA.');
      }
    } finally {
      if (reqAtStart === detailReqSeqRef.current) {
        setAiReadingMode('');
      }
    }
  };

  const handleToggleBulkUid = (uid) => {
    setSelectedBulkUids((prev) => (
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    ));
  };

  const handleBulkAction = async (action, targetUids = selectedBulkUids) => {
    const uidsToRun = Array.isArray(targetUids) ? targetUids : [];
    if (uidsToRun.length === 0) return;
    if (action === 'delete') {
      const ok = await confirmAction({
        title: `Eliminar ${uidsToRun.length} correo(s)`,
        message: `¿Deseas mover ${uidsToRun.length} correo(s) seleccionado(s) a la papelera o eliminarlos?`,
        confirmLabel: 'Eliminar',
        cancelLabel: 'Cancelar',
        variant: 'danger'
      });
      if (!ok) return;
    }

    setBulkBusy(true);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/messages/bulk`, {
        method: 'POST',
        includeJson: true,
        body: JSON.stringify({
          folder: selectedFolder,
          uids: uidsToRun,
          action
        })
      });
      const data = await safeReadJson(res, 'No se pudo completar la acción masiva.');
      if (!res.ok || !data.success) {
        toast.error(data.error || 'No se pudo completar la acción masiva.');
        return;
      }

      const appliedUids = Array.isArray(data.uids) ? data.uids : uidsToRun;
      const affected = new Set(appliedUids);
      const affectedMsgs = messages.filter((m) => affected.has(m.uid));
      if (action === 'delete') {
        for (const uid of appliedUids) {
          purgeBytesCacheForMessage(attachmentBytesCacheRef.current, selectedFolder, uid);
        }
        const unreadDeleted = affectedMsgs.filter((m) => !m.isSeen).length;
        if (unreadDeleted > 0) adjustMailboxUnseen(selectedFolder, -unreadDeleted);
        setMessages((prev) => prev.filter((m) => !affected.has(m.uid)));
        if (affected.has(selectedUid)) {
          closeSelectedMessage();
        }
        toast.success(`${data.count} correo(s) eliminados.`);
      } else if (action === 'mark_read' || action === 'mark_unread') {
        const seenVal = action === 'mark_read';
        const delta = seenVal
          ? -affectedMsgs.filter((m) => !m.isSeen).length
          : affectedMsgs.filter((m) => m.isSeen).length;
        if (delta !== 0) adjustMailboxUnseen(selectedFolder, delta);
        setMessages((prev) => prev.map((m) => (affected.has(m.uid) ? { ...m, isSeen: seenVal } : m)));
        toast.success(`${data.count} correo(s) marcados como ${seenVal ? 'leídos' : 'no leídos'}.`);
      } else if (action === 'flag' || action === 'unflag') {
        const flagVal = action === 'flag';
        setMessages((prev) => prev.map((m) => (affected.has(m.uid) ? { ...m, isFlagged: flagVal } : m)));
        toast.success(`${data.count} correo(s) actualizados.`);
      }
      setSelectedBulkUids((prev) => prev.filter((uid) => !affected.has(uid)));
    } catch {
      toast.error('Error de conexión al ejecutar la acción masiva.');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleServerSearchSubmit = (e) => {
    e?.preventDefault?.();
    const cleaned = searchTerm.trim();
    setServerSearchActive(cleaned);
    closeSelectedMessage();
    loadMessages(selectedFolder, undefined, { offset: 0, append: false, search: cleaned, filter: quickFilter });
  };

  const handleClearServerSearch = () => {
    setSearchTerm('');
    setServerSearchActive('');
    closeSelectedMessage();
    loadMessages(selectedFolder, undefined, { offset: 0, append: false, search: '', filter: quickFilter });
  };

  const handleSelectQuickFilter = (nextFilter) => {
    setQuickFilter(nextFilter);
    setSelectedBulkUids([]);
    if (nextFilter === 'unread' || nextFilter === 'flagged' || quickFilter === 'unread' || quickFilter === 'flagged') {
      closeSelectedMessage();
      loadMessages(selectedFolder, undefined, { offset: 0, append: false, search: serverSearchActive, filter: nextFilter });
    }
  };

  const filteredMessages = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const matched = messages.filter((m) => {
      if (quickFilter === 'unread' && m.isSeen) return false;
      if (quickFilter === 'flagged' && !m.isFlagged) return false;
      if (quickFilter === 'attachments' && !m.hasAttachments) return false;
      if (!q || (serverSearchActive && q === serverSearchActive.toLowerCase())) return true;
      const matchSubject = (m.subject || '').toLowerCase().includes(q);
      const matchFrom = (m.from?.name || '').toLowerCase().includes(q) || (m.from?.address || '').toLowerCase().includes(q);
      const matchTo = Array.isArray(m.to) && m.to.some((t) => (
        (t?.name || '').toLowerCase().includes(q) || (t?.address || '').toLowerCase().includes(q)
      ));
      const matchCc = Array.isArray(m.cc) && m.cc.some((c) => (
        (c?.name || '').toLowerCase().includes(q) || (c?.address || '').toLowerCase().includes(q)
      ));
      return matchSubject || matchFrom || matchTo || matchCc;
    });
    return sortEmailMessages(matched, sortBy, { isOutgoing: isOutgoingFolder });
  }, [messages, searchTerm, quickFilter, serverSearchActive, sortBy, isOutgoingFolder]);

  const visibleUidSet = useMemo(() => new Set(filteredMessages.map((m) => m.uid)), [filteredMessages]);
  const visibleSelectedUids = useMemo(
    () => selectedBulkUids.filter((uid) => visibleUidSet.has(uid)),
    [selectedBulkUids, visibleUidSet]
  );
  const allVisibleSelected = useMemo(
    () => filteredMessages.length > 0 && visibleSelectedUids.length === filteredMessages.length,
    [filteredMessages.length, visibleSelectedUids.length]
  );

  const quickMailboxTabs = useMemo(() => getQuickMailboxTabs(mailboxes), [mailboxes]);

  const handleSelectFolder = useCallback((nextFolder) => {
    if (!nextFolder || nextFolder === selectedFolder) return;
    if (kbdNavTimerRef.current) {
      clearTimeout(kbdNavTimerRef.current);
      kbdNavTimerRef.current = null;
    }
    closeSelectedMessage();
    setSelectedFolder(nextFolder);
    setInboxError('');
    setSearchTerm('');
    setServerSearchActive('');
    setQuickFilter('all');
    setSelectedBulkUids([]);
    loadMessages(nextFolder, undefined, { offset: 0, append: false, search: '', filter: 'all' });
  }, [selectedFolder, closeSelectedMessage, loadMessages]);

  const openNewCompose = useCallback(() => {
    if (!allowCompose || !config?.isConfigured) return;
    setReplyTarget(null);
    setReplyAllMode(false);
    setReplyPrefillText('');
    setForwardTarget(null);
    setForwardAttachments([]);
    setShowComposeModal(true);
  }, [allowCompose, config?.isConfigured]);

  const hasOpenEmail = Boolean(activeTab === 'inbox' && selectedUid && selectedDetailFolder === selectedFolder);

  const selectedSummaryMsg = useMemo(
    () => (hasOpenEmail ? messages.find((m) => m.uid === selectedUid) || null : null),
    [hasOpenEmail, messages, selectedUid]
  );

  const currentFilteredIndex = useMemo(
    () => (hasOpenEmail ? filteredMessages.findIndex((m) => m.uid === selectedUid) : -1),
    [hasOpenEmail, filteredMessages, selectedUid]
  );

  useEffect(() => () => {
    if (kbdNavTimerRef.current) {
      clearTimeout(kbdNavTimerRef.current);
      kbdNavTimerRef.current = null;
    }
  }, []);

  // Atajos de teclado productivos en bandeja (Esc, J/K o ↑/↓ con debounce anti-spam IMAP, R responder, C redactar)
  useEffect(() => {
    if (activeTab !== 'inbox' || !config?.isConfigured) return undefined;
    const handleKey = (e) => {
      if (showComposeModal || showConfigModal || previewAttachmentIdx !== null) return;
      if (typeof document !== 'undefined' && document.querySelector('.modal-overlay')) return;
      const target = e.target;
      const tag = String(target?.tagName || '').toUpperCase();
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable);

      if (e.key === 'Escape' && hasOpenEmail) {
        if (isFullscreenReader) setIsFullscreenReader(false);
        else closeSelectedMessage();
        return;
      }
      if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

      const lower = e.key.toLowerCase();
      if (lower === 'c' && allowCompose && !e.repeat) {
        e.preventDefault();
        openNewCompose();
      } else if (lower === 'r' && hasOpenEmail && selectedDetail && allowCompose && !e.repeat) {
        e.preventDefault();
        setForwardTarget(null);
        setForwardAttachments([]);
        setReplyPrefillText('');
        setReplyTarget(selectedDetail);
        setReplyAllMode(false);
        setShowComposeModal(true);
      } else if ((e.key === 'ArrowDown' || lower === 'j') && filteredMessages.length > 0) {
        e.preventDefault();
        const nextIdx = currentFilteredIndex < 0 ? 0 : Math.min(filteredMessages.length - 1, currentFilteredIndex + 1);
        const nextMsg = filteredMessages[nextIdx];
        if (nextMsg && nextMsg.uid !== selectedUid) {
          setSelectedUid(nextMsg.uid);
          setSelectedDetailFolder(selectedFolder);
          setSelectedDetail(null);
          setDetailError('');
          setLoadingDetail(true);
          if (kbdNavTimerRef.current) clearTimeout(kbdNavTimerRef.current);
          kbdNavTimerRef.current = setTimeout(() => {
            kbdNavTimerRef.current = null;
            handleOpenMessage(nextMsg);
          }, 160);
        }
      } else if ((e.key === 'ArrowUp' || lower === 'k') && filteredMessages.length > 0 && currentFilteredIndex > 0) {
        e.preventDefault();
        const prevMsg = filteredMessages[currentFilteredIndex - 1];
        if (prevMsg && prevMsg.uid !== selectedUid) {
          setSelectedUid(prevMsg.uid);
          setSelectedDetailFolder(selectedFolder);
          setSelectedDetail(null);
          setDetailError('');
          setLoadingDetail(true);
          if (kbdNavTimerRef.current) clearTimeout(kbdNavTimerRef.current);
          kbdNavTimerRef.current = setTimeout(() => {
            kbdNavTimerRef.current = null;
            handleOpenMessage(prevMsg);
          }, 160);
        }
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [
    activeTab,
    config?.isConfigured,
    selectedFolder,
    hasOpenEmail,
    isFullscreenReader,
    showComposeModal,
    showConfigModal,
    previewAttachmentIdx,
    allowCompose,
    selectedDetail,
    filteredMessages,
    currentFilteredIndex,
    selectedUid,
    closeSelectedMessage,
    openNewCompose,
    handleOpenMessage
  ]);

  const sanitizedSrcDoc = useMemo(() => {
    if (!selectedDetail) return '';
    const htmlWithCid = selectedDetail.html
      ? resolveInlineCidImages(selectedDetail.html, selectedDetail.attachments || [])
      : '';
    const safeHtml = htmlWithCid
      ? sanitizeEmailHtmlWithDomPurify(htmlWithCid, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'base', 'meta', 'link'],
        FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover'],
        ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,)/i
      }, DOMPurify)
      : `<pre style="font-family: Arial, sans-serif; white-space: pre-wrap; margin: 0;">${escapeHtmlText(selectedDetail.text || '(Mensaje vacío)')}</pre>`;

    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline';"><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>html,body{margin:0;padding:0;width:100%;min-height:100%;background:#ffffff;color:#0f172a;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;-webkit-text-size-adjust:100%;-webkit-overflow-scrolling:touch;}.email-doc-wrap{box-sizing:border-box;width:100%;padding:12px 14px 20px 14px;overflow-x:auto;-webkit-overflow-scrolling:touch;word-break:break-word;overflow-wrap:anywhere;}img{max-width:100% !important;height:auto !important;}table{border-collapse:collapse;}pre,code{white-space:pre-wrap;word-break:break-word;max-width:100%;}blockquote{margin:8px 0;padding-left:10px;border-left:3px solid #cbd5e1;color:#475569;}</style></head><body><div class="email-doc-wrap">${safeHtml}</div></body></html>`;
  }, [selectedDetail]);

  const toParties = useMemo(
    () => (selectedDetail?.to || []).map((t) => formatEmailParty(t)).filter(Boolean),
    [selectedDetail]
  );
  const ccParties = useMemo(
    () => (selectedDetail?.cc || []).map((c) => formatEmailParty(c)).filter(Boolean),
    [selectedDetail]
  );
  const totalRecipientsCount = toParties.length + ccParties.length;

  return (
    <div className={`email-page-shell${hasOpenEmail ? ' mobile-reading-open' : ''}`}>
      <div className="topbar email-page-topbar" style={{ flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
            <Mail size={24} style={{ color: 'var(--color-primary)' }} /> Correo Corporativo
          </h1>
          <div style={{ margin: 0, fontSize: '0.83rem', color: 'var(--color-text-light)', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <span className="badge badge-primary" style={{ fontSize: '0.72rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
              <UserCheck size={12} /> Usuario: {currentUser?.username || 'Sesión activa'}
            </span>
            <span>
              {config?.isConfigured
                ? `Buzón asignado IMAP/SMTP: ${config.email}`
                : (assignedEmailDisplay
                  ? `Correo asignado: ${assignedEmailDisplay} (conecta tu contraseña IMAP/SMTP)`
                  : 'Conecta y asigna tu cuenta IMAP/SMTP a tu usuario para gestionar correos y enviar reportes.')}
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
          {pushPerm !== 'unsupported' && (
            <button
              type="button"
              className={`btn ${pushPerm === 'default' ? 'btn-primary' : 'btn-outline'}`}
              onClick={handleTogglePushButton}
              title={
                pushPerm === 'granted'
                  ? 'Notificaciones de escritorio activas (clic para probar aviso y verificar correos)'
                  : (pushPerm === 'denied'
                    ? 'Notificaciones bloqueadas en el navegador'
                    : 'Activar notificaciones en escritorio al recibir correos o si falla un envío')
              }
              style={
                pushPerm === 'granted'
                  ? { color: 'var(--color-success)', borderColor: 'var(--color-success)' }
                  : (pushPerm === 'denied' ? { color: 'var(--color-danger)', borderColor: 'var(--color-danger)' } : undefined)
              }
            >
              {pushPerm === 'granted' ? <BellRing size={16} /> : (pushPerm === 'denied' ? <BellOff size={16} /> : <Bell size={16} />)}
              <span>{pushPerm === 'granted' ? 'Escritorio Activo' : (pushPerm === 'denied' ? 'Push Bloqueado' : 'Activar en Escritorio')}</span>
            </button>
          )}
          {allowManageConfig && (
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => setActiveTab('settings')}
            >
              <SettingsIcon size={16} /> Configurar IMAP/SMTP
            </button>
          )}
          {allowCompose && config?.isConfigured && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={openNewCompose}
            >
              <Plus size={16} /> Redactar
            </button>
          )}
        </div>
      </div>

      {/* Banner visible para activar notificaciones de escritorio en 1 clic */}
      {config?.isConfigured && pushPerm === 'default' && !hidePushBanner && activeTab === 'inbox' && (
        <div
          style={{
            marginBottom: '0.85rem',
            padding: '0.65rem 0.95rem',
            borderRadius: 'var(--radius)',
            backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.1)',
            border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.3)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', minWidth: 0, flex: '1 1 240px', fontSize: '0.82rem' }}>
            <BellRing size={18} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
            <span>
              <strong>Notificaciones de Escritorio:</strong> actívalas para recibir avisos nativos en Windows/Mac al instante cuando llegue un correo nuevo o si un correo no se envía.
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleTogglePushButton}
              style={{ fontSize: '0.78rem', padding: '0.36rem 0.8rem' }}
            >
              <BellRing size={14} /> Activar ahora
            </button>
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => setHidePushBanner(true)}
              aria-label="Ocultar aviso de notificaciones"
              style={{ fontSize: '0.76rem', padding: '0.32rem 0.55rem' }}
            >
              Después
            </button>
          </div>
        </div>
      )}

      {/* Pestañas */}
      <div className="email-tabs-bar">
        <button
          type="button"
          className={`btn ${activeTab === 'inbox' ? 'btn-primary' : 'btn-outline'}`}
          onClick={() => setActiveTab('inbox')}
          style={{ fontSize: '0.84rem', padding: '0.45rem 0.9rem' }}
        >
          <Inbox size={16} /> Bandeja IMAP
        </button>
        <button
          type="button"
          className={`btn ${activeTab === 'history' ? 'btn-primary' : 'btn-outline'}`}
          onClick={() => setActiveTab('history')}
          style={{ fontSize: '0.84rem', padding: '0.45rem 0.9rem' }}
        >
          <History size={16} /> Historial de Envíos
        </button>
        {allowManageConfig && (
          <button
            type="button"
            className={`btn ${activeTab === 'settings' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setActiveTab('settings')}
            style={{ fontSize: '0.84rem', padding: '0.45rem 0.9rem' }}
          >
            <SettingsIcon size={16} /> Configuración
          </button>
        )}
      </div>

      {activeTab === 'settings' && allowManageConfig ? (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <EmailSettingsPanel
            embedded
            onSaved={(newCfg) => {
              attachmentBytesCacheRef.current.clear();
              setPreviewAttachmentIdx(null);
              setConfig((prev) => ({ ...(prev || {}), ...(newCfg || {}) }));
              refreshModule?.('security-users');
              loadConfig().then((fresh) => {
                closeSelectedMessage();
                if (fresh?.isConfigured) {
                  loadMailboxes();
                  loadMessages(selectedFolder, fresh?.preferences?.inboxLimit);
                } else {
                  setMailboxes([]);
                  setMessages([]);
                }
              });
            }}
          />
        </div>
      ) : activeTab === 'inbox' ? (
        loadingConfig ? (
          <div className="card" style={{ padding: '2.5rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
            <RefreshCw size={24} className="spin" style={{ marginBottom: '0.6rem' }} />
            <div>Verificando configuración de correo...</div>
          </div>
        ) : !config?.isConfigured ? (
          <div className="card" style={{ padding: '2.5rem', textAlign: 'center', maxWidth: '620px', margin: '1rem auto' }}>
            <Mail size={42} style={{ color: 'var(--color-primary)', marginBottom: '0.75rem' }} />
            <h2 style={{ margin: '0 0 0.5rem', fontSize: '1.2rem' }}>Configura tu correo IMAP / SMTP</h2>
            <p style={{ color: 'var(--color-text-light)', fontSize: '0.88rem', marginBottom: '1.25rem' }}>
              Conecta cPanel, Gmail, Outlook o tu servidor corporativo. Tus credenciales se almacenan cifradas con AES-256-GCM y podrás enviar reportes Excel, PDF, Word y CSV de cortes y movimientos directamente desde el sistema.
            </p>
            {allowManageConfig ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowConfigModal(true)}
              >
                <SettingsIcon size={17} /> Configurar mi correo IMAP / SMTP
              </button>
            ) : (
              <p style={{ color: 'var(--color-text-muted)', fontSize: '0.82rem', margin: 0 }}>
                Tu rol tiene acceso de solo lectura. Solicita permiso de creación o edición en Correo para vincular tu cuenta IMAP/SMTP.
              </p>
            )}
          </div>
        ) : (
          <div className={`card card-flush email-card${hasOpenEmail ? ' has-open-email' : ''}`} style={{ padding: 0, overflow: 'hidden' }}>
            {/* Barra de controles de bandeja: carpetas rápidas en 1 clic + búsqueda IMAP + filtros */}
            <div className="email-inbox-toolbar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '0.55rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                <div className="email-folder-pills" role="tablist" aria-label="Carpetas principales de correo">
                  {quickMailboxTabs.map((tab) => {
                    const isActiveFolder = String(selectedFolder || '').toLowerCase() === String(tab.path || '').toLowerCase();
                    const TabIcon = tab.kind === 'sent'
                      ? Send
                      : (tab.kind === 'drafts'
                        ? FileText
                        : (tab.kind === 'trash' ? Trash2 : Inbox));
                    return (
                      <button
                        key={tab.path}
                        type="button"
                        role="tab"
                        aria-selected={isActiveFolder}
                        className={`email-folder-pill${isActiveFolder ? ' is-active' : ''}`}
                        onClick={() => handleSelectFolder(tab.path)}
                      >
                        <TabIcon size={14} />
                        <span>{tab.label}</span>
                        {tab.unseen > 0 && (
                          <span className="email-folder-pill-badge">{tab.unseen}</span>
                        )}
                      </button>
                    );
                  })}
                </div>

                <select
                  className="form-select email-folder-select"
                  aria-label="Seleccionar carpeta IMAP"
                  value={selectedFolder}
                  onChange={(e) => handleSelectFolder(e.target.value)}
                  style={{ fontSize: '0.78rem', padding: '0.32rem 0.55rem', minHeight: '32px' }}
                >
                  {mailboxes.length === 0 ? (
                    <option value="INBOX">INBOX</option>
                  ) : (
                    mailboxes.map((mb) => (
                      <option key={mb.path} value={mb.path}>
                        {mb.name} {mb.unseen > 0 ? `(${mb.unseen})` : ''}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <form onSubmit={handleServerSearchSubmit} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <div className="email-search-wrap" style={{ display: 'flex', gap: '0.35rem', alignItems: 'center' }}>
                  <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
                    <Search size={15} style={{ position: 'absolute', left: '0.7rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-light)' }} />
                    <input
                      type="text"
                      className="form-input"
                      placeholder={isOutgoingFolder ? 'Buscar destinatario o asunto (Enter = buscar en servidor)...' : 'Buscar en todo el buzón IMAP (Enter)...'}
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      style={{ marginBottom: 0, paddingLeft: '2.2rem', fontSize: '0.84rem' }}
                    />
                  </div>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={loadingMessages}
                    title="Buscar directamente en todos los correos del servidor IMAP"
                    style={{ fontSize: '0.78rem', padding: '0.42rem 0.72rem', whiteSpace: 'nowrap' }}
                  >
                    <Search size={14} /> Servidor
                  </button>
                </div>

                <button
                  type="button"
                  className="btn btn-outline email-refresh-btn"
                  onClick={() => {
                    loadMailboxes();
                    loadMessages(selectedFolder, undefined, { offset: 0, append: false, search: serverSearchActive, filter: quickFilter });
                  }}
                  disabled={loadingMessages}
                >
                  <RefreshCw size={15} className={loadingMessages ? 'spin' : ''} /> Actualizar
                </button>
              </form>

              {/* Chips de filtros rápidos + estado de búsqueda en servidor */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.72rem', color: 'var(--color-text-light)', display: 'inline-flex', alignItems: 'center', gap: '0.2rem', marginRight: '0.15rem' }}>
                    <Filter size={12} /> Filtrar:
                  </span>
                  {[
                    { id: 'all', label: 'Todos' },
                    { id: 'unread', label: 'No leídos' },
                    { id: 'attachments', label: 'Con adjuntos' },
                    { id: 'flagged', label: 'Destacados' }
                  ].map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className={`btn ${quickFilter === f.id ? 'btn-primary' : 'btn-outline'}`}
                      onClick={() => handleSelectQuickFilter(f.id)}
                      style={{ fontSize: '0.73rem', padding: '0.22rem 0.6rem', minHeight: '28px' }}
                    >
                      {f.label}
                    </button>
                  ))}
                  {serverSearchActive && (
                    <span className="badge badge-primary" style={{ fontSize: '0.72rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                      Servidor: &ldquo;{serverSearchActive}&rdquo; ({totalInFolder})
                      <button
                        type="button"
                        onClick={handleClearServerSearch}
                        style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, fontWeight: 700 }}
                        aria-label="Limpiar búsqueda en servidor"
                      >
                        ✕
                      </button>
                    </span>
                  )}
                </div>

                {totalInFolder > 0 && (
                  <span style={{ fontSize: '0.72rem', color: 'var(--color-text-light)' }}>
                    Mostrando {filteredMessages.length} de {totalInFolder.toLocaleString('es-SV')}
                  </span>
                )}
              </div>

              {/* Barra contextual de acciones masivas (solo correos visibles seleccionados) */}
              {visibleSelectedUids.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                    flexWrap: 'wrap',
                    padding: '0.45rem 0.65rem',
                    borderRadius: 'var(--radius)',
                    backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.1)',
                    border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.25)'
                  }}
                >
                  <span style={{ fontSize: '0.78rem', fontWeight: 700 }}>
                    {visibleSelectedUids.length} seleccionado(s)
                  </span>
                  <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                    {allowFlags && (
                      <>
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={bulkBusy}
                          onClick={() => handleBulkAction('mark_read', visibleSelectedUids)}
                          style={{ fontSize: '0.73rem', padding: '0.24rem 0.55rem', minHeight: '28px' }}
                        >
                          <MailOpen size={13} /> Marcar leídos
                        </button>
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={bulkBusy}
                          onClick={() => handleBulkAction('mark_unread', visibleSelectedUids)}
                          style={{ fontSize: '0.73rem', padding: '0.24rem 0.55rem', minHeight: '28px' }}
                        >
                          No leídos
                        </button>
                      </>
                    )}
                    {allowDelete && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={bulkBusy}
                        onClick={() => handleBulkAction('delete', visibleSelectedUids)}
                        style={{ fontSize: '0.73rem', padding: '0.24rem 0.55rem', minHeight: '28px' }}
                      >
                        <Trash2 size={13} /> Eliminar ({visibleSelectedUids.length})
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-outline"
                      disabled={bulkBusy}
                      onClick={() => setSelectedBulkUids([])}
                      style={{ fontSize: '0.73rem', padding: '0.24rem 0.55rem', minHeight: '28px' }}
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Vista dividida en escritorio (estilo Constructia) / Master-Detail a pantalla completa en móvil */}
            <div className={`email-workspace-grid${hasOpenEmail ? ' has-open-email' : ''}`}>
              {/* Lista de correos con subcabecera de conteo + ordenamiento + avatares + botón flotante FAB */}
              <div className="email-list-pane-wrap">
                <div className="email-list-subheader">
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
                    {(allowFlags || allowDelete) && filteredMessages.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedBulkUids(allVisibleSelected ? [] : filteredMessages.map((m) => m.uid));
                        }}
                        title={allVisibleSelected ? 'Deseleccionar todos' : 'Seleccionar todos los visibles'}
                        aria-label="Seleccionar todos los correos visibles"
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          color: visibleSelectedUids.length > 0 ? 'var(--color-primary)' : 'var(--color-text-muted)',
                          cursor: 'pointer',
                          display: 'inline-flex'
                        }}
                      >
                        {allVisibleSelected
                          ? <CheckSquare size={15} />
                          : <Square size={15} />}
                      </button>
                    )}
                    <span style={{ fontWeight: 600 }}>
                      {filteredMessages.length} {filteredMessages.length === 1 ? 'mensaje' : 'mensajes'}
                    </span>
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                    <ArrowUpDown size={13} style={{ color: 'var(--color-text-muted)', flexShrink: 0 }} />
                    <select
                      aria-label="Ordenar correos por"
                      value={sortBy}
                      onChange={(e) => setSortBy(e.target.value)}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--color-text)',
                        fontSize: '0.74rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        outline: 'none'
                      }}
                    >
                      {EMAIL_SORT_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="email-list-pane">
                  {loadingMessages ? (
                    <div style={{ padding: '2.25rem 1rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
                      <RefreshCw size={20} className="spin" /> Cargando correos...
                    </div>
                  ) : inboxError ? (
                    <div style={{ padding: '2rem 1rem', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.65rem' }}>
                      <AlertCircle size={28} style={{ color: 'var(--color-danger)' }} />
                      <div style={{ fontWeight: 700, fontSize: '0.9rem' }}>No se pudo conectar a la bandeja IMAP</div>
                      <div style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', maxWidth: '300px' }}>{inboxError}</div>
                      <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', justifyContent: 'center' }}>
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => {
                            loadMailboxes();
                            loadMessages(selectedFolder, undefined, { offset: 0, append: false, search: serverSearchActive, filter: quickFilter });
                          }}
                          style={{ fontSize: '0.78rem', padding: '0.36rem 0.78rem' }}
                        >
                          <RefreshCw size={14} /> Reintentar
                        </button>
                        {allowManageConfig && (
                          <button
                            type="button"
                            className="btn btn-outline"
                            onClick={() => setActiveTab('settings')}
                            style={{ fontSize: '0.78rem', padding: '0.36rem 0.78rem' }}
                          >
                            <SettingsIcon size={14} /> Configurar IMAP
                          </button>
                        )}
                      </div>
                    </div>
                  ) : filteredMessages.length === 0 ? (
                    <div style={{ padding: '2.5rem 1rem', textAlign: 'center', color: 'var(--color-text-light)', fontSize: '0.88rem' }}>
                      No hay mensajes en esta carpeta.
                    </div>
                  ) : (
                    filteredMessages.map((msg) => {
                      const isSelected = selectedUid === msg.uid && selectedDetailFolder === selectedFolder;
                      const isBulkChecked = selectedBulkUids.includes(msg.uid);
                      const summary = formatMessageListSummary(msg, {
                        isOutgoing: isOutgoingFolder,
                        ownEmail: config?.email || ''
                      });
                      const avatarParty = isOutgoingFolder && Array.isArray(msg.to) && msg.to.length > 0
                        ? msg.to[0]
                        : (msg.from || summary.primaryLabel);
                      const avatar = getEmailAvatarMeta(avatarParty);

                      return (
                        <div
                          key={`${selectedFolder}-${msg.uid}`}
                          onClick={() => handleOpenMessage(msg)}
                          role="button"
                          tabIndex={0}
                          title={summary.tooltip}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleOpenMessage(msg); } }}
                          className={`email-list-item${isSelected ? ' is-selected' : ''}${!msg.isSeen ? ' is-unread' : ''}`}
                        >
                          {/* Avatar circular interactivo (clic selecciona para acciones masivas) */}
                          <button
                            type="button"
                            className={`email-avatar${(allowFlags || allowDelete) ? ' is-selectable' : ''}${isBulkChecked ? ' is-checked' : ''}`}
                            style={isBulkChecked ? undefined : { backgroundColor: avatar.bg, color: avatar.fg }}
                            aria-label={isBulkChecked ? 'Deseleccionar correo' : 'Seleccionar correo'}
                            title={(allowFlags || allowDelete) ? 'Clic para seleccionar en bloque' : summary.primaryLabel}
                            onClick={(e) => {
                              if (!allowFlags && !allowDelete) return;
                              e.stopPropagation();
                              handleToggleBulkUid(msg.uid);
                            }}
                          >
                            {isBulkChecked ? <Check size={16} /> : avatar.initials}
                          </button>

                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.45rem', alignItems: 'center' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', minWidth: 0 }}>
                                {!msg.isSeen && <span className="email-unread-dot" aria-label="No leído" />}
                                <span style={{ fontWeight: msg.isSeen ? 600 : 700, fontSize: '0.84rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {summary.primaryLabel}
                                </span>
                              </div>
                              <span
                                title={formatDateShort(msg.date)}
                                style={{ fontSize: '0.71rem', color: msg.isSeen ? 'var(--color-text-muted)' : 'var(--color-primary)', fontWeight: msg.isSeen ? 500 : 700, whiteSpace: 'nowrap', flexShrink: 0 }}
                              >
                                {formatRelativeEmailDate(msg.date)}
                              </span>
                            </div>

                            {summary.secondaryLabel && (
                              <div style={{ fontSize: '0.73rem', color: 'var(--color-text-light)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: '0.08rem' }}>
                                {summary.secondaryLabel}
                              </div>
                            )}

                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.4rem', marginTop: '0.16rem' }}>
                              <div style={{ fontWeight: msg.isSeen ? 400 : 700, fontSize: '0.82rem', color: msg.isSeen ? 'var(--color-text-light)' : 'var(--color-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>
                                {msg.subject || '(Sin asunto)'}
                              </div>
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.28rem', flexShrink: 0 }}>
                                {msg.hasAttachments && (
                                  <span title="Incluye archivos adjuntos" style={{ color: 'var(--color-text-muted)', display: 'inline-flex' }}>
                                    <Paperclip size={13} />
                                  </span>
                                )}
                                <button
                                  type="button"
                                  aria-label={msg.isFlagged ? 'Quitar destacado' : 'Destacar correo'}
                                  onClick={(e) => { e.stopPropagation(); handleToggleFlag(msg, '\\Flagged'); }}
                                  style={{
                                    background: 'none',
                                    border: 'none',
                                    cursor: allowFlags ? 'pointer' : 'default',
                                    padding: '2px',
                                    color: msg.isFlagged ? '#eab308' : 'var(--color-text-muted)',
                                    display: 'inline-flex'
                                  }}
                                >
                                  <Star size={14} fill={msg.isFlagged ? '#eab308' : 'none'} />
                                </button>
                              </div>
                            </div>

                            {summary.mailboxLabel && (
                              <div style={{ marginTop: '0.14rem', fontSize: '0.7rem', color: 'var(--color-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                De: {summary.mailboxLabel} · {formatSize(msg.size)}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {!loadingMessages && hasMoreMessages && (
                    <div style={{ padding: '0.85rem', textAlign: 'center', borderTop: '1px solid var(--color-border)' }}>
                      <button
                        type="button"
                        className="btn btn-outline"
                        disabled={loadingMoreMessages}
                        onClick={() => loadMessages(selectedFolder, undefined, {
                          offset: nextOffset,
                          append: true,
                          search: serverSearchActive,
                          filter: quickFilter
                        })}
                        style={{ fontSize: '0.8rem', padding: '0.42rem 1rem' }}
                      >
                        {loadingMoreMessages ? <RefreshCw size={14} className="spin" /> : null}
                        {loadingMoreMessages ? 'Cargando más correos...' : `Cargar más correos antiguos (${messages.length} de ${totalInFolder.toLocaleString('es-SV')})`}
                      </button>
                    </div>
                  )}
                </div>

                {/* Botón flotante (FAB) estilo Constructia para redactar correo en 1 clic */}
                {allowCompose && config?.isConfigured && (
                  <button
                    type="button"
                    className="email-fab-compose"
                    onClick={openNewCompose}
                    title="Redactar nuevo correo (Tecla C)"
                    aria-label="Redactar nuevo correo"
                  >
                    <Pencil size={20} />
                  </button>
                )}
              </div>

              {/* Visor de correo o estado vacío elegante en escritorio */}
              {!hasOpenEmail ? (
                <div className="email-empty-reader">
                  <div className="email-empty-reader-icon">
                    <Mail size={32} />
                  </div>
                  <div style={{ fontWeight: 700, fontSize: '1.02rem', color: 'var(--color-text)' }}>
                    Selecciona un correo para leerlo
                  </div>
                  <div style={{ fontSize: '0.83rem', maxWidth: '340px', lineHeight: 1.5 }}>
                    Explora tus mensajes a la izquierda, busca en todo el servidor IMAP o redacta un correo con reportes de cortes y movimientos.
                  </div>
                  {allowCompose && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={openNewCompose}
                      style={{ marginTop: '0.35rem', padding: '0.48rem 1.05rem', fontSize: '0.84rem' }}
                    >
                      <Pencil size={15} /> Redactar nuevo correo
                    </button>
                  )}
                  <div className="email-shortcut-strip">
                    <span className="email-shortcut-chip"><kbd>↑ / ↓</kbd> Navegar</span>
                    <span className="email-shortcut-chip"><kbd>R</kbd> Responder</span>
                    <span className="email-shortcut-chip"><kbd>C</kbd> Redactar</span>
                    <span className="email-shortcut-chip"><kbd>Esc</kbd> Cerrar</span>
                  </div>
                </div>
              ) : (
                <div
                  ref={readerPaneRef}
                  className={`email-reader-pane${isFullscreenReader ? ' is-fullscreen' : ''}`}
                >
                  <div className="email-reader-header">
                    <div className="email-reader-nav-group">
                      <button
                        type="button"
                        className="btn btn-outline email-back-btn"
                        onClick={closeSelectedMessage}
                        title="Volver a la lista de correos"
                      >
                        <ArrowLeft size={15} /> Volver
                      </button>

                      {filteredMessages.length > 1 && currentFilteredIndex >= 0 && (
                        <div className="email-reader-pager">
                          <button
                            type="button"
                            className="btn btn-outline"
                            disabled={currentFilteredIndex <= 0}
                            onClick={() => handleOpenMessage(filteredMessages[currentFilteredIndex - 1])}
                            title="Correo anterior"
                            aria-label="Correo anterior"
                            style={{ padding: '0.32rem 0.45rem', minHeight: '34px' }}
                          >
                            <ChevronLeft size={15} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline"
                            disabled={currentFilteredIndex >= filteredMessages.length - 1}
                            onClick={() => handleOpenMessage(filteredMessages[currentFilteredIndex + 1])}
                            title="Siguiente correo"
                            aria-label="Siguiente correo"
                            style={{ padding: '0.32rem 0.45rem', minHeight: '34px' }}
                          >
                            <ChevronRight size={15} />
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="email-reader-actions">
                      {selectedDetail && allowCreateMovement && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          onClick={handlePrefillMovementFromEmail}
                          title="Extraer contenedor, fecha, temperaturas y productos de este correo para registrar un Movimiento"
                          style={{ fontSize: '0.78rem', padding: '0.34rem 0.65rem', minHeight: '34px', color: 'var(--color-success)', borderColor: 'var(--color-success)' }}
                        >
                          <ArrowRightLeft size={14} /> <span className="email-action-label-sm">Crear Movimiento</span>
                        </button>
                      )}
                      {selectedDetail && allowCompose && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => {
                            setForwardTarget(null);
                            setForwardAttachments([]);
                            setReplyPrefillText('');
                            setReplyTarget(selectedDetail);
                            setReplyAllMode(false);
                            setShowComposeModal(true);
                          }}
                          style={{ fontSize: '0.78rem', padding: '0.34rem 0.68rem', minHeight: '34px' }}
                        >
                          <Reply size={14} /> <span>Responder</span>
                        </button>
                      )}
                      {selectedDetail && allowCompose && totalRecipientsCount > 1 && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          onClick={() => {
                            setForwardTarget(null);
                            setForwardAttachments([]);
                            setReplyPrefillText('');
                            setReplyTarget(selectedDetail);
                            setReplyAllMode(true);
                            setShowComposeModal(true);
                          }}
                          title="Responder a todos"
                          style={{ fontSize: '0.78rem', padding: '0.34rem 0.65rem', minHeight: '34px' }}
                        >
                          <ReplyAll size={14} /> <span className="email-action-label-sm">A todos</span>
                        </button>
                      )}
                      {selectedDetail && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={Boolean(aiReadingMode)}
                          onClick={() => handleAiRead('summarize')}
                          title="Generar resumen ejecutivo de este correo con Copiloto IA"
                          style={{ fontSize: '0.78rem', padding: '0.34rem 0.65rem', minHeight: '34px', color: 'var(--color-primary)', borderColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.45)' }}
                        >
                          {aiReadingMode === 'summarize' ? <RefreshCw size={14} className="spin" /> : <Sparkles size={14} />}
                          <span className="email-action-label-sm">Resumir IA</span>
                        </button>
                      )}
                      {selectedDetail && allowCompose && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={Boolean(aiReadingMode)}
                          onClick={() => handleAiRead('reply_suggestions')}
                          title="Generar 3 respuestas rápidas sugeridas con Copiloto IA"
                          style={{ fontSize: '0.78rem', padding: '0.34rem 0.65rem', minHeight: '34px' }}
                        >
                          {aiReadingMode === 'reply_suggestions' ? <RefreshCw size={14} className="spin" /> : <Send size={14} />}
                          <span className="email-action-label-sm">Sugerir respuestas</span>
                        </button>
                      )}
                      {selectedDetail && allowCompose && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={preparingForward}
                          onClick={handleForwardMessage}
                          title="Reenviar correo con sus adjuntos"
                          style={{ fontSize: '0.78rem', padding: '0.34rem 0.65rem', minHeight: '34px' }}
                        >
                          {preparingForward ? <RefreshCw size={14} className="spin" /> : <Forward size={14} />}
                          <span className="email-action-label-sm">Reenviar</span>
                        </button>
                      )}
                      {selectedDetail && allowFlags && (
                        <>
                          <button
                            type="button"
                            className="btn btn-outline"
                            onClick={() => {
                              const current = messages.find((m) => m.uid === selectedUid);
                              if (current) handleToggleFlag(current, '\\Flagged');
                            }}
                            title={selectedSummaryMsg?.isFlagged ? 'Quitar destacado' : 'Destacar correo'}
                            aria-label={selectedSummaryMsg?.isFlagged ? 'Quitar destacado' : 'Destacar correo'}
                            style={{ fontSize: '0.78rem', padding: '0.34rem 0.55rem', minHeight: '34px', color: selectedSummaryMsg?.isFlagged ? '#eab308' : undefined }}
                          >
                            <Star size={14} fill={selectedSummaryMsg?.isFlagged ? '#eab308' : 'none'} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline"
                            onClick={() => {
                              const current = messages.find((m) => m.uid === selectedUid);
                              if (current) handleToggleFlag(current, '\\Seen');
                            }}
                            title="Marcar como leído / no leído"
                            aria-label="Marcar como leído o no leído"
                            style={{ fontSize: '0.78rem', padding: '0.34rem 0.6rem', minHeight: '34px' }}
                          >
                            <MailOpen size={14} /> <span className="email-action-label-sm">Leído</span>
                          </button>
                        </>
                      )}
                      {selectedDetail && allowDelete && (
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={() => handleDeleteMessage(selectedUid)}
                          title="Eliminar correo"
                          aria-label="Eliminar correo"
                          style={{ fontSize: '0.78rem', padding: '0.34rem 0.6rem', minHeight: '34px' }}
                        >
                          <Trash2 size={14} /> <span className="email-action-label-sm">Eliminar</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-outline"
                        onClick={() => setIsFullscreenReader((prev) => !prev)}
                        title={isFullscreenReader ? 'Salir de pantalla completa' : 'Ampliar lectura a pantalla completa'}
                        aria-label={isFullscreenReader ? 'Salir de pantalla completa' : 'Pantalla completa'}
                        style={{ fontSize: '0.78rem', padding: '0.34rem 0.58rem', minHeight: '34px' }}
                      >
                        {isFullscreenReader ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                      </button>
                    </div>
                  </div>

                  {loadingDetail ? (
                    <div style={{ padding: '1.5rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                      {selectedSummaryMsg && (
                        <div style={{ borderBottom: '1px solid var(--color-border)', paddingBottom: '0.65rem' }}>
                          <h3 style={{ margin: '0 0 0.25rem', fontSize: '1rem' }}>{selectedSummaryMsg.subject}</h3>
                          <div style={{ fontSize: '0.78rem', color: 'var(--color-text-light)' }}>
                            {formatEmailParty(selectedSummaryMsg.from)} · {formatDateShort(selectedSummaryMsg.date)}
                          </div>
                        </div>
                      )}
                      <div style={{ padding: '2rem 1rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
                        <RefreshCw size={22} className="spin" style={{ marginBottom: '0.5rem' }} />
                        <div>Cargando contenido del correo...</div>
                      </div>
                    </div>
                  ) : detailError ? (
                    <div style={{ padding: '2rem 1rem', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem' }}>
                      <AlertCircle size={28} style={{ color: 'var(--color-danger)' }} />
                      <div style={{ fontWeight: 600, fontSize: '0.92rem' }}>No se pudo cargar este correo</div>
                      <div style={{ fontSize: '0.82rem', color: 'var(--color-text-light)', maxWidth: '420px' }}>{detailError}</div>
                      {selectedSummaryMsg && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => handleOpenMessage(selectedSummaryMsg)}
                          style={{ fontSize: '0.82rem' }}
                        >
                          <RefreshCw size={14} /> Reintentar
                        </button>
                      )}
                    </div>
                  ) : selectedDetail ? (
                    <div className="email-reader-body">
                      {(() => {
                        const senderParty = selectedDetail.from?.[0] || null;
                        const senderAvatar = getEmailAvatarMeta(senderParty || selectedDetail.subject);
                        return (
                          <div className="email-reader-sender-card">
                            <div
                              className="email-avatar"
                              style={{ width: '40px', height: '40px', fontSize: '0.85rem', backgroundColor: senderAvatar.bg, color: senderAvatar.fg }}
                              aria-hidden="true"
                            >
                              {senderAvatar.initials}
                            </div>
                            <div className="email-reader-meta" style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem', flexWrap: 'wrap' }}>
                                <h3 style={{ margin: '0 0 0.25rem', fontSize: '1.04rem', lineHeight: 1.3, wordBreak: 'break-word' }}>
                                  {selectedDetail.subject || '(Sin asunto)'}
                                </h3>
                                <span className="badge badge-gray" style={{ fontSize: '0.7rem', whiteSpace: 'nowrap' }}>
                                  {formatDateShort(selectedDetail.date)}
                                </span>
                              </div>
                              <div style={{ fontSize: '0.79rem', color: 'var(--color-text-light)', display: 'flex', flexDirection: 'column', gap: '0.18rem', wordBreak: 'break-word' }}>
                                <div>
                                  <strong style={{ color: 'var(--color-text)' }}>De:</strong> {selectedDetail.from?.map((f) => formatEmailParty(f)).filter(Boolean).join(', ')}
                                </div>

                                {totalRecipientsCount > 2 ? (
                                  <>
                                    {!showAllRecipients ? (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
                                          <strong>Para:</strong> {toParties[0] || ccParties[0] || ''}
                                          {totalRecipientsCount > 1 ? ` y ${totalRecipientsCount - 1} más` : ''}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() => setShowAllRecipients(true)}
                                          style={{
                                            background: 'none',
                                            border: 'none',
                                            padding: 0,
                                            color: 'var(--color-primary)',
                                            fontSize: '0.75rem',
                                            fontWeight: 600,
                                            cursor: 'pointer',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: '0.15rem'
                                          }}
                                        >
                                          Ver todos ({totalRecipientsCount}) <ChevronDown size={13} />
                                        </button>
                                      </div>
                                    ) : (
                                      <>
                                        {toParties.length > 0 && <div><strong>Para:</strong> {toParties.join(', ')}</div>}
                                        {ccParties.length > 0 && <div><strong>CC:</strong> {ccParties.join(', ')}</div>}
                                        <button
                                          type="button"
                                          onClick={() => setShowAllRecipients(false)}
                                          style={{
                                            alignSelf: 'flex-start',
                                            background: 'none',
                                            border: 'none',
                                            padding: 0,
                                            color: 'var(--color-primary)',
                                            fontSize: '0.75rem',
                                            fontWeight: 600,
                                            cursor: 'pointer',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: '0.15rem'
                                          }}
                                        >
                                          Ocultar destinatarios <ChevronUp size={13} />
                                        </button>
                                      </>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    {toParties.length > 0 && <div><strong>Para:</strong> {toParties.join(', ')}</div>}
                                    {ccParties.length > 0 && <div><strong>CC:</strong> {ccParties.join(', ')}</div>}
                                  </>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })()}

                      {aiReadingMode && (
                        <div
                          style={{
                            padding: '0.6rem 0.85rem',
                            borderRadius: 'var(--radius)',
                            border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.3)',
                            backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)',
                            fontSize: '0.8rem',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.5rem'
                          }}
                        >
                          <RefreshCw size={14} className="spin" style={{ color: 'var(--color-primary)' }} />
                          <span>{aiReadingMode === 'summarize' ? 'Generando resumen ejecutivo con Copiloto IA...' : 'Preparando respuestas sugeridas con Copiloto IA...'}</span>
                        </div>
                      )}

                      {aiSummary && (
                        <div
                          style={{
                            padding: '0.75rem 0.95rem',
                            borderRadius: 'var(--radius)',
                            border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.35)',
                            backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)',
                            fontSize: '0.81rem',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '0.45rem'
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', color: 'var(--color-primary)' }}>
                              <Sparkles size={14} /> Resumen Ejecutivo IA
                            </strong>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                              <span
                                className={`badge ${aiSummary.urgency === 'alta' ? 'badge-danger' : (aiSummary.urgency === 'baja' ? 'badge-success' : 'badge-warning')}`}
                                style={{ fontSize: '0.68rem', textTransform: 'uppercase' }}
                              >
                                Urgencia: {aiSummary.urgency}
                              </span>
                              <button
                                type="button"
                                onClick={() => setAiSummary(null)}
                                aria-label="Cerrar resumen IA"
                                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-muted)', padding: '2px', display: 'inline-flex' }}
                              >
                                <X size={14} />
                              </button>
                            </div>
                          </div>
                          <p style={{ margin: 0, lineHeight: 1.48 }}>{aiSummary.summary}</p>
                          {Array.isArray(aiSummary.keyPoints) && aiSummary.keyPoints.length > 0 && (
                            <ul style={{ margin: '0.1rem 0', paddingLeft: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.18rem' }}>
                              {aiSummary.keyPoints.map((pt, i) => <li key={i}>{pt}</li>)}
                            </ul>
                          )}
                          {Array.isArray(aiSummary.actionItems) && aiSummary.actionItems.length > 0 && (
                            <div style={{ fontSize: '0.78rem' }}>
                              <strong>Acciones sugeridas:</strong> {aiSummary.actionItems.join(' · ')}
                            </div>
                          )}
                          {Array.isArray(aiSummary.detectedData) && aiSummary.detectedData.length > 0 && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem', marginTop: '0.1rem' }}>
                              {aiSummary.detectedData.map((item, i) => (
                                <span key={i} className="badge badge-gray" style={{ fontSize: '0.7rem' }}>
                                  {item}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {aiReplies.length > 0 && allowCompose && (
                        <div
                          style={{
                            padding: '0.7rem 0.9rem',
                            borderRadius: 'var(--radius)',
                            border: '1px solid rgba(16, 185, 129, 0.35)',
                            backgroundColor: 'rgba(16, 185, 129, 0.07)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '0.45rem'
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                            <strong style={{ fontSize: '0.79rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem', color: 'var(--color-success)' }}>
                              <Sparkles size={13} /> Respuestas sugeridas por IA (clic para redactar)
                            </strong>
                            <button
                              type="button"
                              onClick={() => setAiReplies([])}
                              aria-label="Cerrar respuestas sugeridas"
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-muted)', padding: '2px', display: 'inline-flex' }}
                            >
                              <X size={14} />
                            </button>
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                            {aiReplies.map((s, idx) => (
                              <button
                                key={idx}
                                type="button"
                                className="btn btn-outline"
                                title={s.bodyText}
                                onClick={() => {
                                  setForwardTarget(null);
                                  setForwardAttachments([]);
                                  setReplyTarget(selectedDetail);
                                  setReplyAllMode(false);
                                  setReplyPrefillText(s.bodyText || '');
                                  setShowComposeModal(true);
                                }}
                                style={{ fontSize: '0.76rem', padding: '0.32rem 0.68rem', minHeight: '32px', textAlign: 'left' }}
                              >
                                {s.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {selectedDetail.attachments?.length > 0 && (
                        <div className="email-attachments-strip">
                          <div style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--color-text-light)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                            <Paperclip size={13} /> Archivos adjuntos ({selectedDetail.attachments.length})
                          </div>
                          <div className="email-attachments-list">
                            {selectedDetail.attachments.map((att, idx) => {
                              const isDownloadingThis = downloadingAttIdx === (Number.isInteger(Number(att.index)) ? Number(att.index) : idx);
                              return (
                                <div key={`${att.filename}-${idx}`} className="email-attachment-chip">
                                  <button
                                    type="button"
                                    onClick={() => setPreviewAttachmentIdx(idx)}
                                    title={`Visualizar ${att.filename} en el navegador`}
                                    className="email-attachment-name-btn"
                                  >
                                    {att.filename}{' '}
                                    <span style={{ color: 'var(--color-text-light)', fontWeight: 400 }}>
                                      ({formatSize(att.size)})
                                    </span>
                                  </button>
                                  <div className="email-attachment-btns">
                                    <button
                                      type="button"
                                      className="btn btn-outline"
                                      onClick={() => setPreviewAttachmentIdx(idx)}
                                      title="Visualizar dentro del navegador"
                                      style={{ fontSize: '0.74rem', padding: '0.26rem 0.55rem', minHeight: '30px' }}
                                    >
                                      <Eye size={13} /> Ver
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-primary"
                                      disabled={isDownloadingThis}
                                      onClick={() => handleDownloadAttachment(att, idx)}
                                      title="Descargar archivo"
                                      style={{ fontSize: '0.74rem', padding: '0.26rem 0.58rem', minHeight: '30px' }}
                                    >
                                      {isDownloadingThis ? <RefreshCw size={13} className="spin" /> : <Download size={13} />}
                                      {isDownloadingThis ? '...' : 'Descargar'}
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div className="email-reader-iframe-wrap">
                        <iframe
                          sandbox=""
                          srcDoc={sanitizedSrcDoc}
                          title="Contenido del correo electrónico"
                          className="email-reader-iframe"
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        )
      ) : (
        /* Historial de Envíos */
        <div className="card" style={{ padding: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', marginBottom: '0.85rem' }}>
            <div style={{ fontWeight: 700, fontSize: '0.95rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Send size={16} style={{ color: 'var(--color-primary)' }} /> Registro de Correos Enviados
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              {isAdmin && (
                <select
                  className="form-select"
                  value={historyScope}
                  onChange={(e) => setHistoryScope(e.target.value)}
                  style={{ marginBottom: 0, width: 'auto', fontSize: '0.82rem' }}
                >
                  <option value="mine">Mis envíos</option>
                  <option value="all">Todos los usuarios</option>
                </select>
              )}
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => loadHistory(historyScope)}
                disabled={loadingHistory}
                style={{ fontSize: '0.8rem', padding: '0.38rem 0.75rem' }}
              >
                <RefreshCw size={14} className={loadingHistory ? 'spin' : ''} /> Actualizar
              </button>
            </div>
          </div>

          {loadingHistory ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
              <RefreshCw size={20} className="spin" /> Cargando historial...
            </div>
          ) : history.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)', fontSize: '0.88rem' }}>
              Aún no se han registrado envíos de correo desde el sistema.
            </div>
          ) : (
            <div className="table-container">
              <table className="table">
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th>Estado</th>
                    <th>Tipo</th>
                    <th>Destinatarios</th>
                    <th>Asunto</th>
                    <th>Adjuntos</th>
                    {historyScope === 'all' && <th>Usuario</th>}
                  </tr>
                </thead>
                <tbody>
                  {history.map((item) => (
                    <tr key={item.id}>
                      <td style={{ whiteSpace: 'nowrap', fontSize: '0.8rem' }}>{formatDateShort(item.created_at)}</td>
                      <td>
                        {item.status === 'SENT' ? (
                          <span className="badge badge-success" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                            <CheckCircle2 size={12} /> Enviado
                          </span>
                        ) : (
                          <span className="badge badge-danger" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }} title={item.error_message || ''}>
                            <AlertCircle size={12} /> Error
                          </span>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: '0.8rem' }}>
                        {ENTITY_LABELS[item.entity_type] || item.entity_type || 'Correo'}
                      </td>
                      <td style={{ fontSize: '0.8rem', maxWidth: '220px', wordBreak: 'break-word' }}>{item.to_emails}</td>
                      <td style={{ fontSize: '0.82rem', maxWidth: '260px', wordBreak: 'break-word' }}>
                        <div>{item.subject}</div>
                        {item.status !== 'SENT' && item.error_message && (
                          <div style={{ fontSize: '0.72rem', color: 'var(--color-danger)' }}>{item.error_message}</div>
                        )}
                      </td>
                      <td style={{ fontSize: '0.76rem' }}>
                        {Array.isArray(item.attachments_meta) && item.attachments_meta.length > 0
                          ? item.attachments_meta.map((a) => a.filename).join(', ')
                          : '—'}
                      </td>
                      {historyScope === 'all' && <td style={{ fontSize: '0.8rem' }}>{item.username || '—'}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <EmailConfigModal
        isOpen={allowManageConfig && showConfigModal}
        onClose={() => setShowConfigModal(false)}
        onSaved={(newCfg) => {
          const merged = { ...(configRef.current || {}), ...(newCfg || {}) };
          setConfig((prev) => ({ ...(prev || {}), ...(newCfg || {}) }));
          refreshModule?.('security-users');
          detailReqSeqRef.current += 1;
          setSelectedUid(null);
          setSelectedDetailFolder(null);
          setSelectedDetail(null);
          if (merged?.isConfigured) {
            loadMailboxes();
            loadMessages('INBOX');
          } else {
            setMailboxes([]);
            setMessages([]);
          }
        }}
      />

      <EmailAttachmentPreviewModal
        isOpen={previewAttachmentIdx !== null && Boolean(selectedDetail?.attachments?.[previewAttachmentIdx])}
        onClose={() => setPreviewAttachmentIdx(null)}
        attachment={previewAttachmentIdx !== null ? selectedDetail?.attachments?.[previewAttachmentIdx] : null}
        attachmentIndex={previewAttachmentIdx ?? 0}
        allAttachments={selectedDetail?.attachments || []}
        onSelectAttachment={(nextIdx) => setPreviewAttachmentIdx(nextIdx)}
        messageUid={selectedUid}
        folder={selectedDetailFolder || selectedFolder}
        cachedBytesMap={attachmentBytesCacheRef}
      />

      <ComposeEmailModal
        isOpen={showComposeModal}
        onClose={() => {
          setShowComposeModal(false);
          setForwardTarget(null);
          setForwardAttachments([]);
          setReplyPrefillText('');
        }}
        replyTo={replyTarget}
        replyAll={replyAllMode}
        replyPrefillText={replyPrefillText}
        forwardFrom={forwardTarget}
        initialAttachments={forwardAttachments}
        signature={config?.signature || ''}
        emailConfig={config}
        onSent={() => {
          if (activeTab === 'history') loadHistory(historyScope);
          if (activeTab === 'inbox' && isOutgoingFolder) {
            loadMessages(selectedFolder, undefined, { offset: 0, append: false, search: serverSearchActive, filter: quickFilter });
          }
        }}
      />
    </div>
  );
};

export default EmailClient;
