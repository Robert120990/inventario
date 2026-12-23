import React, { useState, useEffect, useCallback, useMemo } from 'react';
import DOMPurify from 'dompurify';
import {
  Mail, Inbox, Send, RefreshCw, Settings as SettingsIcon, Search,
  Star, Trash2, Paperclip, Download, Reply, MailOpen, History,
  ArrowLeft, CheckCircle2, AlertCircle, Plus
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import { confirmAction } from '../Common/ConfirmDialog';
import EmailConfigModal from './EmailConfigModal';
import EmailSettingsPanel from './EmailSettingsPanel';
import ComposeEmailModal from './ComposeEmailModal';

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

const EmailClient = () => {
  const { currentUser, canCreate, canEdit, canDelete } = useInventory();
  const allowCompose = canCreate('email');
  const allowFlags = canEdit('email');
  const allowDelete = canDelete('email');
  const isAdmin = String(currentUser?.role || '').toLowerCase() === 'admin';

  const [activeTab, setActiveTab] = useState('inbox'); // 'inbox' | 'history'
  const [config, setConfig] = useState(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [showComposeModal, setShowComposeModal] = useState(false);
  const [replyTarget, setReplyTarget] = useState(null);

  const [mailboxes, setMailboxes] = useState([]);
  const [selectedFolder, setSelectedFolder] = useState('INBOX');
  const [messages, setMessages] = useState([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  const [selectedUid, setSelectedUid] = useState(null);
  const [selectedDetail, setSelectedDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [history, setHistory] = useState([]);
  const [historyScope, setHistoryScope] = useState('mine');
  const [loadingHistory, setLoadingHistory] = useState(false);

  const loadConfig = useCallback(async () => {
    setLoadingConfig(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/email/config`, {
        headers: getAuthHeaders(false)
      });
      if (!res.ok) {
        setConfig({ isConfigured: false });
        return null;
      }
      const data = await res.json();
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
      const res = await fetch(`${API_BASE_URL}/api/email/mailboxes`, {
        headers: getAuthHeaders(false)
      });
      if (!res.ok) return;
      const data = await res.json();
      setMailboxes(Array.isArray(data.mailboxes) ? data.mailboxes : []);
    } catch {
      // noop
    }
  }, []);

  const loadMessages = useCallback(async (folder = 'INBOX', limitOverride) => {
    const limit = Math.min(Math.max(Number(limitOverride || config?.preferences?.inboxLimit || 30), 10), 50);
    setLoadingMessages(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/email/messages?folder=${encodeURIComponent(folder)}&limit=${limit}`,
        { headers: getAuthHeaders(false) }
      );
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Error al cargar mensajes IMAP.');
        setMessages([]);
        return;
      }
      setMessages(Array.isArray(data.messages) ? data.messages : []);
    } catch {
      toast.error('Error de conexión al leer correos.');
    } finally {
      setLoadingMessages(false);
    }
  }, [config?.preferences?.inboxLimit]);

  const loadHistory = useCallback(async (scope = 'mine') => {
    setLoadingHistory(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/email/history?limit=100&scope=${encodeURIComponent(scope)}`,
        { headers: getAuthHeaders(false) }
      );
      const data = await res.json();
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
    loadConfig().then((cfg) => {
      if (cfg?.isConfigured) {
        loadMailboxes();
        loadMessages('INBOX', cfg?.preferences?.inboxLimit);
      }
    });
  }, []);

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

  const handleOpenMessage = async (msg) => {
    setSelectedUid(msg.uid);
    setSelectedDetail(null);
    setLoadingDetail(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/email/messages/${encodeURIComponent(msg.uid)}?folder=${encodeURIComponent(selectedFolder)}`,
        { headers: getAuthHeaders(false) }
      );
      const data = await res.json();
      if (!res.ok || !data.message) {
        toast.error(data.error || 'No se pudo abrir el mensaje.');
        return;
      }
      setSelectedDetail(data.message);
      setMessages((prev) => prev.map((m) => (m.uid === msg.uid ? { ...m, isSeen: true } : m)));
    } catch {
      toast.error('Error de conexión al abrir el correo.');
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleToggleFlag = async (msg, flag) => {
    if (!allowFlags) return;
    const isCurrentlySet = flag === '\\Flagged' ? msg.isFlagged : msg.isSeen;
    try {
      const res = await fetch(`${API_BASE_URL}/api/email/messages/${encodeURIComponent(msg.uid)}/flags`, {
        method: 'PUT',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          folder: selectedFolder,
          flag,
          add: !isCurrentlySet
        })
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error || 'No se pudo actualizar el estado del correo.');
        return;
      }
      setMessages((prev) => prev.map((m) => (
        m.uid === msg.uid
          ? { ...m, [flag === '\\Flagged' ? 'isFlagged' : 'isSeen']: !isCurrentlySet }
          : m
      )));
    } catch {
      toast.error('Error al actualizar estado del correo.');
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

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/email/messages/${encodeURIComponent(uid)}?folder=${encodeURIComponent(selectedFolder)}`,
        { method: 'DELETE', headers: getAuthHeaders(false) }
      );
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error || 'No se pudo eliminar el correo.');
        return;
      }
      toast.success('Correo eliminado.');
      setMessages((prev) => prev.filter((m) => m.uid !== uid));
      if (selectedUid === uid) {
        setSelectedUid(null);
        setSelectedDetail(null);
      }
    } catch {
      toast.error('Error al eliminar el correo.');
    }
  };

  const handleDownloadAttachment = (att) => {
    if (!att?.contentBase64) {
      toast.error('Este adjunto excede el tamaño de descarga directa (5 MB).');
      return;
    }
    try {
      const binary = atob(att.contentBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: att.contentType || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = att.filename || 'adjunto';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      toast.error('No se pudo descargar el adjunto.');
    }
  };

  const filteredMessages = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => (
      (m.subject || '').toLowerCase().includes(q) ||
      (m.from?.name || '').toLowerCase().includes(q) ||
      (m.from?.address || '').toLowerCase().includes(q)
    ));
  }, [messages, searchTerm]);

  const sanitizedSrcDoc = useMemo(() => {
    if (!selectedDetail) return '';
    const safeHtml = selectedDetail.html
      ? DOMPurify.sanitize(selectedDetail.html, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
        FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover']
      })
      : `<pre style="font-family: Arial, sans-serif; white-space: pre-wrap; margin: 0;">${escapeHtmlText(selectedDetail.text || '(Mensaje vacío)')}</pre>`;

    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><style>body{font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#0f172a;padding:14px;margin:0;word-break:break-word;}img{max-width:100%;height:auto;}table{max-width:100%;}</style></head><body>${safeHtml}</body></html>`;
  }, [selectedDetail]);

  return (
    <div>
      <div className="topbar" style={{ flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
            <Mail size={24} style={{ color: 'var(--color-primary)' }} /> Correo Corporativo
          </h1>
          <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--color-text-light)' }}>
            {config?.isConfigured
              ? `Sincronizado IMAP/SMTP: ${config.email}`
              : 'Conecta tu cuenta IMAP y SMTP para gestionar correos y enviar cortes o movimientos.'}
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => setActiveTab('settings')}
          >
            <SettingsIcon size={16} /> Configurar IMAP/SMTP
          </button>
          {allowCompose && config?.isConfigured && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => { setReplyTarget(null); setShowComposeModal(true); }}
            >
              <Plus size={16} /> Redactar
            </button>
          )}
        </div>
      </div>

      {/* Pestañas */}
      <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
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
          <History size={16} /> Historial de Envíos (Cortes y Movimientos)
        </button>
        <button
          type="button"
          className={`btn ${activeTab === 'settings' ? 'btn-primary' : 'btn-outline'}`}
          onClick={() => setActiveTab('settings')}
          style={{ fontSize: '0.84rem', padding: '0.45rem 0.9rem' }}
        >
          <SettingsIcon size={16} /> Configuración
        </button>
      </div>

      {activeTab === 'settings' ? (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <EmailSettingsPanel
            embedded
            onSaved={(newCfg) => {
              setConfig((prev) => ({ ...(prev || {}), ...newCfg }));
              loadConfig().then((fresh) => {
                if (fresh?.isConfigured) {
                  loadMailboxes();
                  loadMessages(selectedFolder, fresh?.preferences?.inboxLimit);
                } else {
                  setMailboxes([]);
                  setMessages([]);
                  setSelectedUid(null);
                  setSelectedDetail(null);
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
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowConfigModal(true)}
            >
              <SettingsIcon size={17} /> Configurar mi correo IMAP / SMTP
            </button>
          </div>
        ) : (
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            {/* Barra de controles de bandeja */}
            <div
              style={{
                padding: '0.75rem 1rem',
                borderBottom: '1px solid var(--color-border)',
                display: 'flex',
                alignItems: 'center',
                gap: '0.65rem',
                flexWrap: 'wrap',
                backgroundColor: 'var(--color-surface)'
              }}
            >
              <select
                className="form-select"
                aria-label="Seleccionar carpeta IMAP"
                value={selectedFolder}
                onChange={(e) => {
                  const next = e.target.value;
                  setSelectedFolder(next);
                  setSelectedUid(null);
                  setSelectedDetail(null);
                  loadMessages(next);
                }}
                style={{ marginBottom: 0, width: 'auto', minWidth: '170px', flex: '0 1 210px' }}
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

              <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 0 }}>
                <Search size={15} style={{ position: 'absolute', left: '0.7rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-light)' }} />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Filtrar por remitente o asunto..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  style={{ marginBottom: 0, paddingLeft: '2.2rem', fontSize: '0.84rem' }}
                />
              </div>

              <button
                type="button"
                className="btn btn-outline"
                onClick={() => { loadMailboxes(); loadMessages(selectedFolder); }}
                disabled={loadingMessages}
                style={{ fontSize: '0.82rem', padding: '0.42rem 0.8rem' }}
              >
                <RefreshCw size={15} className={loadingMessages ? 'spin' : ''} /> Actualizar
              </button>
            </div>

            {/* Vista dividida adaptable */}
            <div style={{ display: 'grid', gridTemplateColumns: selectedUid ? 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))' : '1fr', minHeight: '420px' }}>
              {/* Lista de correos */}
              <div style={{ borderRight: selectedUid ? '1px solid var(--color-border)' : 'none', maxHeight: '68vh', overflowY: 'auto' }}>
                {loadingMessages ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
                    <RefreshCw size={20} className="spin" /> Cargando correos...
                  </div>
                ) : filteredMessages.length === 0 ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)', fontSize: '0.88rem' }}>
                    No hay mensajes en esta carpeta.
                  </div>
                ) : (
                  filteredMessages.map((msg) => {
                    const isSelected = selectedUid === msg.uid;
                    return (
                      <div
                        key={msg.uid}
                        onClick={() => handleOpenMessage(msg)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleOpenMessage(msg); } }}
                        style={{
                          padding: '0.75rem 1rem',
                          borderBottom: '1px solid var(--color-border)',
                          cursor: 'pointer',
                          backgroundColor: isSelected
                            ? 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.14)'
                            : (!msg.isSeen ? 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)' : 'transparent'),
                          display: 'flex',
                          gap: '0.6rem',
                          alignItems: 'flex-start'
                        }}
                      >
                        <button
                          type="button"
                          aria-label={msg.isFlagged ? 'Quitar destacado' : 'Destacar correo'}
                          onClick={(e) => { e.stopPropagation(); handleToggleFlag(msg, '\\Flagged'); }}
                          style={{
                            background: 'none',
                            border: 'none',
                            cursor: allowFlags ? 'pointer' : 'default',
                            padding: '2px',
                            color: msg.isFlagged ? '#eab308' : 'var(--color-text-muted)'
                          }}
                        >
                          <Star size={15} fill={msg.isFlagged ? '#eab308' : 'none'} />
                        </button>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', alignItems: 'baseline' }}>
                            <span style={{ fontWeight: msg.isSeen ? 500 : 700, fontSize: '0.84rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {msg.from?.name || msg.from?.address}
                            </span>
                            <span style={{ fontSize: '0.72rem', color: 'var(--color-text-light)', whiteSpace: 'nowrap' }}>
                              {formatDateShort(msg.date)}
                            </span>
                          </div>
                          <div style={{ fontWeight: msg.isSeen ? 400 : 700, fontSize: '0.83rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: '0.15rem' }}>
                            {msg.subject}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.2rem', fontSize: '0.72rem', color: 'var(--color-text-light)' }}>
                            <span>{formatSize(msg.size)}</span>
                            {msg.hasAttachments && <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}><Paperclip size={11} /> Adjunto</span>}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Visor de correo */}
              {selectedUid && (
                <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, maxHeight: '68vh' }}>
                  <div style={{ padding: '0.7rem 1rem', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', backgroundColor: 'var(--color-surface)' }}>
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={() => { setSelectedUid(null); setSelectedDetail(null); }}
                      style={{ fontSize: '0.78rem', padding: '0.32rem 0.65rem' }}
                    >
                      <ArrowLeft size={14} /> Cerrar
                    </button>
                    {selectedDetail && (
                      <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                        {allowCompose && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => { setReplyTarget(selectedDetail); setShowComposeModal(true); }}
                            style={{ fontSize: '0.78rem', padding: '0.32rem 0.7rem' }}
                          >
                            <Reply size={14} /> Responder
                          </button>
                        )}
                        {allowFlags && (
                          <button
                            type="button"
                            className="btn btn-outline"
                            onClick={() => {
                              const current = messages.find((m) => m.uid === selectedUid);
                              if (current) handleToggleFlag(current, '\\Seen');
                            }}
                            style={{ fontSize: '0.78rem', padding: '0.32rem 0.65rem' }}
                          >
                            <MailOpen size={14} /> Leído/No leído
                          </button>
                        )}
                        {allowDelete && (
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() => handleDeleteMessage(selectedUid)}
                            style={{ fontSize: '0.78rem', padding: '0.32rem 0.65rem' }}
                          >
                            <Trash2 size={14} /> Eliminar
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {loadingDetail ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
                      <RefreshCw size={20} className="spin" /> Cargando mensaje...
                    </div>
                  ) : selectedDetail ? (
                    <div style={{ padding: '0.9rem 1rem', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                      <div>
                        <h3 style={{ margin: '0 0 0.35rem', fontSize: '1.02rem' }}>{selectedDetail.subject}</h3>
                        <div style={{ fontSize: '0.78rem', color: 'var(--color-text-light)', display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
                          <div><strong>De:</strong> {selectedDetail.from?.map((f) => `${f.name} <${f.address}>`).join(', ')}</div>
                          {selectedDetail.to?.length > 0 && <div><strong>Para:</strong> {selectedDetail.to.map((t) => t.address || t.name).join(', ')}</div>}
                          {selectedDetail.cc?.length > 0 && <div><strong>CC:</strong> {selectedDetail.cc.map((t) => t.address || t.name).join(', ')}</div>}
                          <div><strong>Fecha:</strong> {formatDateShort(selectedDetail.date)}</div>
                        </div>
                      </div>

                      {selectedDetail.attachments?.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', padding: '0.6rem', borderRadius: 'var(--radius)', backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
                          {selectedDetail.attachments.map((att, idx) => (
                            <button
                              key={`${att.filename}-${idx}`}
                              type="button"
                              className="btn btn-outline"
                              onClick={() => handleDownloadAttachment(att)}
                              style={{ fontSize: '0.75rem', padding: '0.3rem 0.6rem' }}
                            >
                              <Download size={13} /> {att.filename} ({formatSize(att.size)})
                            </button>
                          ))}
                        </div>
                      )}

                      <iframe
                        sandbox=""
                        srcDoc={sanitizedSrcDoc}
                        title="Contenido del correo electrónico"
                        style={{
                          width: '100%',
                          minHeight: '320px',
                          flex: 1,
                          border: '1px solid var(--color-border)',
                          borderRadius: 'var(--radius)',
                          backgroundColor: '#ffffff'
                        }}
                      />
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
        isOpen={showConfigModal}
        onClose={() => setShowConfigModal(false)}
        onSaved={(newCfg) => {
          setConfig(newCfg);
          if (newCfg?.isConfigured) {
            loadMailboxes();
            loadMessages('INBOX');
          } else {
            setMailboxes([]);
            setMessages([]);
            setSelectedUid(null);
            setSelectedDetail(null);
          }
        }}
      />

      <ComposeEmailModal
        isOpen={showComposeModal}
        onClose={() => setShowComposeModal(false)}
        replyTo={replyTarget}
        signature={config?.signature || ''}
        emailConfig={config}
        onSent={() => {
          if (activeTab === 'history') loadHistory(historyScope);
        }}
      />
    </div>
  );
};

export default EmailClient;
