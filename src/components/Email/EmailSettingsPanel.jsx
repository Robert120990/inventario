import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Server, Key, Save, CheckCircle2, AlertCircle, RefreshCw,
  Eye, EyeOff, Trash2, ShieldCheck, Send, FileText, Users, Sliders,
  Plus, Search, RotateCcw, Globe, Bell, BellRing, BellOff
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import { confirmAction } from '../Common/ConfirmDialog';
import RichEmailEditor from './RichEmailEditor';
import { htmlToPlainText } from '../../utils/emailHtmlUtils';
import {
  MAIL_PRESETS,
  detectMailPreset,
  CONTACT_CATEGORIES,
  DOCUMENT_TEMPLATE_DEFS,
  emailApiFetch,
  safeReadJson
} from '../../utils/emailSettingsUtils';
import {
  getNotificationPermission,
  requestPushNotificationPermission,
  showSystemPushNotification,
  notifyEmailConfigUpdated
} from '../../utils/emailPushNotifications';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const gridTwoCols = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
  gap: '0.85rem'
};

const EmailSettingsPanel = ({ embedded = false, initialTab = 'account', onSaved, onClose }) => {
  const { currentUser, isAdmin, syncCurrentUserEmail } = useInventory();

  const [activeTab, setActiveTab] = useState(initialTab);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [savingGlobal, setSavingGlobal] = useState(false);

  // Cuenta y servidores
  const [email, setEmail] = useState('');
  const [assignedEmail, setAssignedEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [authUsername, setAuthUsername] = useState('');
  const [replyTo, setReplyTo] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [hasPassword, setHasPassword] = useState(false);
  const [imapHost, setImapHost] = useState('box5644.bluehost.com');
  const [imapPort, setImapPort] = useState(993);
  const [imapSecure, setImapSecure] = useState(true);
  const [imapTlsReject, setImapTlsReject] = useState(true);
  const [smtpHost, setSmtpHost] = useState('box5644.bluehost.com');
  const [smtpPort, setSmtpPort] = useState(465);
  const [smtpSecure, setSmtpSecure] = useState(true);
  const [smtpTlsReject, setSmtpTlsReject] = useState(true);
  const [preset, setPreset] = useState('cpanel');
  const [testResult, setTestResult] = useState(null);
  const [testEmailTarget, setTestEmailTarget] = useState('');

  // Firma y preferencias
  const [defaultTo, setDefaultTo] = useState('');
  const [defaultCc, setDefaultCc] = useState('');
  const [defaultBcc, setDefaultBcc] = useState('');
  const [signatureHtml, setSignatureHtml] = useState('');
  const [sigInitialHtml, setSigInitialHtml] = useState('');
  const [sigResetKey, setSigResetKey] = useState(0);
  const [preferences, setPreferences] = useState({
    saveToSent: true,
    sentFolder: '',
    trashFolder: '',
    inboxLimit: 30,
    autoRefreshMinutes: 0,
    autoIncludeTable: false,
    pushNotifyIncoming: true,
    pushNotifyFailed: true,
    pushSoundEnabled: true,
    pushCheckIntervalMinutes: 1
  });
  const [pushPermission, setPushPermission] = useState(() => getNotificationPermission());

  useEffect(() => {
    const syncPerm = () => setPushPermission(getNotificationPermission());
    window.addEventListener('email:push-permission-changed', syncPerm);
    window.addEventListener('focus', syncPerm);
    return () => {
      window.removeEventListener('email:push-permission-changed', syncPerm);
      window.removeEventListener('focus', syncPerm);
    };
  }, []);

  // Plantillas por documento
  const [templates, setTemplates] = useState({});
  const [selectedDocKey, setSelectedDocKey] = useState('daily_cut');

  // Contactos frecuentes
  const [contacts, setContacts] = useState([]);
  const [contactSearch, setContactSearch] = useState('');
  const [contactDomainFilter, setContactDomainFilter] = useState('all'); // 'all' | 'somoscmi' | 'sipesv' | 'other'
  const [syncingContacts, setSyncingContacts] = useState(false);
  const [newContactName, setNewContactName] = useState('');
  const [newContactEmail, setNewContactEmail] = useState('');
  const [newContactCategory, setNewContactCategory] = useState('CMI');

  // Políticas globales (admin)
  const [globalSettings, setGlobalSettings] = useState({
    defaultImapHost: 'box5644.bluehost.com',
    defaultImapPort: 993,
    defaultImapSecure: true,
    defaultSmtpHost: 'box5644.bluehost.com',
    defaultSmtpPort: 465,
    defaultSmtpSecure: true,
    maxAttachmentMb: 10,
    maxAttachmentsCount: 10,
    allowInlineImages: true,
    defaultSaveToSent: true,
    allowedRecipientDomains: [],
    defaultSignature: '',
    defaultSignatureHtml: ''
  });
  const [domainsInput, setDomainsInput] = useState('');
  const [globalSigInitialHtml, setGlobalSigInitialHtml] = useState('');
  const [globalSigResetKey, setGlobalSigResetKey] = useState(0);
  const currentUserEmail = currentUser?.email || '';

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/config`);
      if (!res.ok) return;
      const data = await safeReadJson(res);
      if (data._nonJson) return;

      const effectiveAssigned = data.assigned_email || currentUserEmail;
      setAssignedEmail(effectiveAssigned);
      setEmail(data.email || effectiveAssigned || '');
      setDisplayName(data.display_name || '');
      setAuthUsername(data.auth_username || '');
      setReplyTo(data.reply_to || '');
      setImapHost(data.imap_host || 'box5644.bluehost.com');
      setImapPort(Number(data.imap_port || 993));
      setImapSecure(data.imap_secure !== false);
      setImapTlsReject(data.imap_tls_reject_unauthorized !== false);
      setSmtpHost(data.smtp_host || 'box5644.bluehost.com');
      setSmtpPort(Number(data.smtp_port || 465));
      setSmtpSecure(data.smtp_secure !== false);
      setSmtpTlsReject(data.smtp_tls_reject_unauthorized !== false);
      setDefaultTo(data.default_to || '');
      setDefaultCc(data.default_cc || '');
      setDefaultBcc(data.default_bcc || '');
      setHasPassword(Boolean(data.hasPassword));
      setTestEmailTarget(data.email || effectiveAssigned || '');
      setPreset(detectMailPreset(data.imap_host, data.smtp_host));

      const sigHtml = data.signature_html || (data.signature ? `<p style="margin:0;">${String(data.signature).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n?|\n/g, '<br>')}</p>` : '');
      setSignatureHtml(sigHtml);
      setSigInitialHtml(sigHtml);
      setSigResetKey((k) => k + 1);

      if (data.preferences && typeof data.preferences === 'object') {
        const pushInt = data.preferences.pushCheckIntervalMinutes === undefined || data.preferences.pushCheckIntervalMinutes === null
          ? 1
          : Number(data.preferences.pushCheckIntervalMinutes);
        setPreferences({
          saveToSent: data.preferences.saveToSent !== false,
          sentFolder: data.preferences.sentFolder || '',
          trashFolder: data.preferences.trashFolder || '',
          inboxLimit: Number(data.preferences.inboxLimit || 30),
          autoRefreshMinutes: Number(data.preferences.autoRefreshMinutes || 0),
          autoIncludeTable: Boolean(data.preferences.autoIncludeTable),
          pushNotifyIncoming: data.preferences.pushNotifyIncoming !== false,
          pushNotifyFailed: data.preferences.pushNotifyFailed !== false,
          pushSoundEnabled: data.preferences.pushSoundEnabled !== false,
          pushCheckIntervalMinutes: [0, 0.5, 1, 2, 5, 10].includes(pushInt) ? pushInt : 1
        });
      }

      setTemplates(data.templates && typeof data.templates === 'object' ? data.templates : {});
      setContacts(Array.isArray(data.contacts) ? data.contacts : []);

      if (data.globalSettings && typeof data.globalSettings === 'object') {
        setGlobalSettings(data.globalSettings);
        setDomainsInput(Array.isArray(data.globalSettings.allowedRecipientDomains) ? data.globalSettings.allowedRecipientDomains.join(', ') : '');
        const gSigHtml = data.globalSettings.defaultSignatureHtml || '';
        setGlobalSigInitialHtml(gSigHtml);
        setGlobalSigResetKey((k) => k + 1);
      }
    } catch (err) {
      console.error('Error al cargar configuración de correo:', err);
    } finally {
      setLoading(false);
    }
  }, [currentUserEmail]);

  useEffect(() => {
    setPassword('');
    setShowPassword(false);
    setTestResult(null);
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    setActiveTab(initialTab || 'account');
  }, [initialTab]);

  const applyPreset = (presetId) => {
    setPreset(presetId);
    const chosen = MAIL_PRESETS.find((p) => p.id === presetId);
    if (chosen && chosen.imap_host) {
      setImapHost(chosen.imap_host);
      setImapPort(chosen.imap_port);
      setImapSecure(chosen.imap_secure);
      setSmtpHost(chosen.smtp_host);
      setSmtpPort(chosen.smtp_port);
      setSmtpSecure(chosen.smtp_secure);
      setTestResult(null);
    }
  };

  const handleTestConnection = async () => {
    if (!email.trim() || (!password && !hasPassword)) {
      toast.error('Ingresa el correo y contraseña para probar IMAP y SMTP.');
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/test`, {
        method: 'POST',
        includeJson: true,
        body: JSON.stringify({
          email: email.trim(),
          auth_username: authUsername.trim() || undefined,
          password: password || undefined,
          imap_host: imapHost.trim(),
          imap_port: Number(imapPort) || 993,
          imap_secure: imapSecure,
          imap_tls_reject_unauthorized: imapTlsReject,
          smtp_host: smtpHost.trim(),
          smtp_port: Number(smtpPort) || 465,
          smtp_secure: smtpSecure,
          smtp_tls_reject_unauthorized: smtpTlsReject
        })
      });
      const data = await safeReadJson(res, 'No se pudo ejecutar la prueba de conexión.');
      if (!res.ok) {
        toast.error(data.error || 'No se pudo ejecutar la prueba de conexión.');
        setTestResult({
          success: false,
          imap: { ok: false, error: data.error || 'Error de validación' },
          smtp: { ok: false, error: data.error || 'Error de validación' }
        });
        return;
      }
      setTestResult(data);
      if (data.success) {
        toast.success('Conexiones IMAP y SMTP verificadas correctamente.');
      } else {
        toast.error('Al menos una conexión falló. Revisa el detalle IMAP / SMTP.');
      }
    } catch {
      toast.error('Error de red al probar conexión de correo.');
    } finally {
      setTesting(false);
    }
  };

  const handleTestSend = async () => {
    const target = (testEmailTarget || email).trim();
    if (!target || !email.trim() || (!password && !hasPassword)) {
      toast.error('Completa remitente, contraseña y destinatario de prueba.');
      return;
    }
    setSendingTest(true);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/test-send`, {
        method: 'POST',
        includeJson: true,
        body: JSON.stringify({
          to: target,
          email: email.trim(),
          display_name: displayName.trim(),
          auth_username: authUsername.trim() || undefined,
          reply_to: replyTo.trim() || undefined,
          password: password || undefined,
          smtp_host: smtpHost.trim(),
          smtp_port: Number(smtpPort) || 465,
          smtp_secure: smtpSecure,
          smtp_tls_reject_unauthorized: smtpTlsReject
        })
      });
      const data = await safeReadJson(res, 'No se pudo enviar el correo de prueba.');
      if (!res.ok || !data.success) {
        toast.error(data.error || 'No se pudo enviar el correo de prueba.');
        return;
      }
      toast.success(`Correo de prueba enviado a ${target}.`);
    } catch {
      toast.error('Error de red al enviar correo de prueba.');
    } finally {
      setSendingTest(false);
    }
  };

  const handleSaveUserConfig = async (e) => {
    e?.preventDefault?.();
    if (!email.trim()) {
      setActiveTab('account');
      toast.error('El correo electrónico es obligatorio.');
      return;
    }
    if (!password && !hasPassword) {
      setActiveTab('account');
      toast.error('Ingresa la contraseña o contraseña de aplicación.');
      return;
    }
    setSaving(true);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/config`, {
        method: 'POST',
        includeJson: true,
        body: JSON.stringify({
          email: email.trim(),
          display_name: displayName.trim(),
          auth_username: authUsername.trim(),
          reply_to: replyTo.trim(),
          password: password || undefined,
          imap_host: imapHost.trim(),
          imap_port: Number(imapPort) || 993,
          imap_secure: imapSecure,
          imap_tls_reject_unauthorized: imapTlsReject,
          smtp_host: smtpHost.trim(),
          smtp_port: Number(smtpPort) || 465,
          smtp_secure: smtpSecure,
          smtp_tls_reject_unauthorized: smtpTlsReject,
          default_to: defaultTo.trim(),
          default_cc: defaultCc.trim(),
          default_bcc: defaultBcc.trim(),
          signature: htmlToPlainText(signatureHtml),
          signature_html: signatureHtml,
          preferences,
          templates,
          contacts
        })
      });
      const data = await safeReadJson(res, 'Error al guardar la configuración de correo.');
      if (!res.ok || !data.success) {
        toast.error(data.error || 'Error al guardar la configuración de correo.');
        return;
      }
      toast.success('Configuración completa de correo guardada.');
      const nextAssigned = data.config?.assigned_email || data.config?.email || email.trim().toLowerCase();
      setAssignedEmail(nextAssigned);
      syncCurrentUserEmail?.(nextAssigned);
      setHasPassword(true);
      setPassword('');
      notifyEmailConfigUpdated();
      onSaved?.(data.config);
      if (!embedded) onClose?.();
    } catch {
      toast.error('Error de red al guardar la configuración.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveGlobalSettings = async () => {
    if (!isAdmin) return;
    setSavingGlobal(true);
    try {
      const domains = domainsInput
        .split(/[,;\s\n]+/)
        .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
        .filter(Boolean);
      const payload = {
        ...globalSettings,
        allowedRecipientDomains: domains,
        defaultSignature: htmlToPlainText(globalSettings.defaultSignatureHtml || '')
      };
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/global-settings`, {
        method: 'PUT',
        includeJson: true,
        body: JSON.stringify(payload)
      });
      const data = await safeReadJson(res, 'No se pudieron guardar las políticas globales.');
      if (!res.ok || !data.success) {
        toast.error(data.error || 'No se pudieron guardar las políticas globales.');
        return;
      }
      setGlobalSettings(data.settings);
      setDomainsInput((data.settings.allowedRecipientDomains || []).join(', '));
      toast.success('Políticas globales de correo guardadas.');
      onSaved?.({ ...(email ? { email, isConfigured: hasPassword } : {}), globalSettings: data.settings });
    } catch {
      toast.error('Error de red al guardar políticas globales.');
    } finally {
      setSavingGlobal(false);
    }
  };

  const handleDisconnect = async () => {
    const ok = await confirmAction({
      title: 'Desconectar cuenta de correo',
      message: 'Se eliminarán tus credenciales IMAP/SMTP guardadas en el servidor. El historial de envíos se conservará.',
      confirmLabel: 'Desconectar',
      cancelLabel: 'Cancelar',
      variant: 'danger'
    });
    if (!ok) return;

    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/config`, {
        method: 'DELETE'
      });
      const data = await safeReadJson(res, 'No se pudo desconectar la cuenta.');
      if (!res.ok) {
        toast.error(data.error || 'No se pudo desconectar la cuenta.');
        return;
      }
      const preservedAssigned = data.assigned_email || assignedEmail || '';
      toast.success('Cuenta de correo desconectada.');
      setHasPassword(false);
      setPassword('');
      if (preservedAssigned) {
        setEmail(preservedAssigned);
      }
      notifyEmailConfigUpdated();
      onSaved?.({ isConfigured: false, email: preservedAssigned, assigned_email: preservedAssigned });
      if (!embedded) onClose?.();
    } catch {
      toast.error('Error de red al desconectar la cuenta.');
    }
  };

  const selectedDocDef = useMemo(
    () => DOCUMENT_TEMPLATE_DEFS.find((d) => d.key === selectedDocKey) || DOCUMENT_TEMPLATE_DEFS[0],
    [selectedDocKey]
  );

  const currentTpl = templates[selectedDocDef.key] || {};

  const updateTemplateField = (field, value) => {
    setTemplates((prev) => ({
      ...prev,
      [selectedDocDef.key]: {
        ...(prev[selectedDocDef.key] || {}),
        [field]: value
      }
    }));
  };

  const toggleTemplateFormat = (formatId) => {
    const currentFormats = Array.isArray(currentTpl.defaultFormats) && currentTpl.defaultFormats.length > 0
      ? currentTpl.defaultFormats
      : selectedDocDef.defaultFormats;
    const exists = currentFormats.includes(formatId);
    const nextFormats = exists
      ? currentFormats.filter((f) => f !== formatId)
      : [...currentFormats, formatId];
    updateTemplateField('defaultFormats', nextFormats);
  };

  const resetSelectedTemplate = () => {
    setTemplates((prev) => {
      const copy = { ...prev };
      delete copy[selectedDocDef.key];
      return copy;
    });
    toast.success(`Plantilla "${selectedDocDef.label}" restaurada a valores predeterminados.`);
  };

  const handleAddContact = () => {
    const addr = newContactEmail.trim();
    if (!/^[^\s@<>(),;:"'[\]\\]+@[^\s@<>(),;:"'[\]\\]+\.[^\s@<>(),;:"'[\]\\]{2,}$/.test(addr)) {
      toast.error('Ingresa un correo electrónico válido.');
      return;
    }
    if (contacts.some((c) => c.email.toLowerCase() === addr.toLowerCase())) {
      toast.error('Ese correo ya existe en tus contactos frecuentes.');
      return;
    }
    setContacts((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: newContactName.trim() || addr,
        email: addr,
        category: newContactCategory
      }
    ]);
    setNewContactName('');
    setNewContactEmail('');
    toast.success('Contacto agregado. Recuerda pulsar "Guardar Configuración".');
  };

  const handleSyncContactsFromMailbox = async () => {
    setSyncingContacts(true);
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/contacts/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includePrioritySearch: true })
      });
      const data = await safeReadJson(res, 'Error al sincronizar contactos desde Enviados y Recibidos.');
      if (!res.ok) {
        toast.error(data.error || 'No se pudieron importar contactos del buzón.');
        return;
      }
      const syncedContacts = Array.isArray(data.contacts) ? data.contacts : contacts;
      if (Array.isArray(data.contacts)) {
        setContacts(data.contacts);
      }
      const added = Number(data.stats?.addedCount || 0);
      const pri = Number(data.stats?.priorityCount || 0);
      const total = Number(data.stats?.totalCount || (data.contacts?.length || 0));
      toast.success(`Contactos sincronizados: +${added} nuevos (${total} totales · ${pri} de somoscmi/sipesv).`);
      onSaved?.({ contacts: syncedContacts });
    } catch (err) {
      toast.error(err?.message || 'Error de conexión al sincronizar contactos.');
    } finally {
      setSyncingContacts(false);
    }
  };

  const contactDomainCounts = useMemo(() => {
    let somoscmi = 0;
    let sipesv = 0;
    let other = 0;
    for (const c of contacts) {
      const lower = String(c?.email || '').toLowerCase();
      if (lower.endsWith('@somoscmi.com') || lower.includes('.somoscmi.com')) somoscmi += 1;
      else if (lower.endsWith('@sipesv.com') || lower.includes('.sipesv.com')) sipesv += 1;
      else other += 1;
    }
    return { all: contacts.length, somoscmi, sipesv, other };
  }, [contacts]);

  const filteredContacts = useMemo(() => {
    const q = contactSearch.trim().toLowerCase();
    return contacts.filter((c) => {
      const lowerEmail = String(c?.email || '').toLowerCase();
      if (contactDomainFilter === 'somoscmi' && !(lowerEmail.endsWith('@somoscmi.com') || lowerEmail.includes('.somoscmi.com'))) return false;
      if (contactDomainFilter === 'sipesv' && !(lowerEmail.endsWith('@sipesv.com') || lowerEmail.includes('.sipesv.com'))) return false;
      if (contactDomainFilter === 'other' && (lowerEmail.endsWith('@somoscmi.com') || lowerEmail.includes('.somoscmi.com') || lowerEmail.endsWith('@sipesv.com') || lowerEmail.includes('.sipesv.com'))) return false;
      if (!q) return true;
      return (
        (c.name || '').toLowerCase().includes(q) ||
        lowerEmail.includes(q) ||
        (c.category || '').toLowerCase().includes(q) ||
        (c.notes || '').toLowerCase().includes(q)
      );
    });
  }, [contacts, contactSearch, contactDomainFilter]);

  const tabs = [
    { id: 'account', label: 'Cuenta y Servidores', icon: Server },
    { id: 'signature', label: 'Firma y Preferencias', icon: Sliders },
    { id: 'templates', label: 'Plantillas', icon: FileText },
    { id: 'contacts', label: `Contactos (${contacts.length})`, icon: Users },
    ...(isAdmin ? [{ id: 'global', label: 'Políticas Globales', icon: Globe }] : [])
  ];

  const activeFormats = Array.isArray(currentTpl.defaultFormats) && currentTpl.defaultFormats.length > 0
    ? currentTpl.defaultFormats
    : selectedDocDef.defaultFormats;

  return (
    <form onSubmit={handleSaveUserConfig} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, width: '100%' }}>
      {/* Navegación por pestañas */}
      <div
        style={{
          display: 'flex',
          gap: '0.4rem',
          flexWrap: 'wrap',
          padding: embedded ? '0.85rem 1rem' : '0.75rem 1.35rem',
          borderBottom: '1px solid var(--color-border)',
          backgroundColor: 'var(--color-surface)'
        }}
      >
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`btn ${active ? 'btn-primary' : 'btn-outline'}`}
              style={{ fontSize: '0.78rem', padding: '0.38rem 0.72rem', whiteSpace: 'nowrap' }}
            >
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
      </div>

      {/* Cuerpo */}
      <div
        className={embedded ? '' : 'modal-scroll-body'}
        style={{
          padding: embedded ? '1.15rem 1rem' : '1.15rem 1.35rem',
          display: 'flex',
          flexDirection: 'column',
          gap: '1rem'
        }}
      >
        {loading ? (
          <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
            <RefreshCw size={22} className="spin" style={{ marginBottom: '0.5rem' }} />
            <div>Cargando configuración de correo...</div>
          </div>
        ) : (
          <>
            {/* ===================================== TAB 1: CUENTA Y SERVIDORES ===================================== */}
            {activeTab === 'account' && (
              <>
                <div
                  style={{
                    padding: '0.75rem 0.9rem',
                    borderRadius: 'var(--radius)',
                    border: '1px solid var(--color-border)',
                    backgroundColor: 'var(--color-surface)',
                    fontSize: '0.8rem',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '0.5rem'
                  }}
                >
                  <div>
                    <strong>Asignado al usuario:</strong> {currentUser?.username || '—'}
                    {assignedEmail ? ` (${assignedEmail})` : ''}
                  </div>
                  <span style={{ fontSize: '0.74rem', color: 'var(--color-text-light)' }}>
                    Este correo queda vinculado a tu usuario y también sirve para iniciar sesión en el sistema.
                  </span>
                </div>

                <div>
                  <label className="form-label" style={{ marginBottom: '0.45rem' }}>Proveedor / Configuración Rápida</label>
                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                    {MAIL_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => applyPreset(p.id)}
                        className={`btn ${preset === p.id ? 'btn-primary' : 'btn-outline'}`}
                        style={{ padding: '0.35rem 0.75rem', fontSize: '0.78rem' }}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={gridTwoCols}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="email-cfg-addr">
                      Correo Electrónico Asignado *
                    </label>
                    <input
                      id="email-cfg-addr"
                      type="email"
                      className="form-input"
                      placeholder="usuario@empresa.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      readOnly={Boolean(!isAdmin && assignedEmail)}
                      required
                      style={{
                        marginBottom: 0,
                        ...(!isAdmin && assignedEmail ? { opacity: 0.85, cursor: 'not-allowed' } : {})
                      }}
                    />
                    {!isAdmin && assignedEmail && (
                      <p style={{ margin: '0.25rem 0 0', fontSize: '0.71rem', color: 'var(--color-text-light)' }}>
                        Asignado a tu cuenta de usuario. Solo un administrador puede reasignarlo en Seguridad → Usuarios.
                      </p>
                    )}
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="email-cfg-name">Nombre de Remitente (opcional)</label>
                    <input
                      id="email-cfg-name"
                      type="text"
                      className="form-input"
                      placeholder="Ej. Operaciones Cuarto Frío"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      style={{ marginBottom: 0 }}
                    />
                  </div>
                </div>

                <div style={gridTwoCols}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="email-cfg-auth-user">Usuario de Autenticación (si difiere del correo)</label>
                    <input
                      id="email-cfg-auth-user"
                      type="text"
                      className="form-input"
                      placeholder="Opcional: igual al correo si se deja vacío"
                      value={authUsername}
                      onChange={(e) => setAuthUsername(e.target.value)}
                      style={{ marginBottom: 0 }}
                    />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="email-cfg-reply-to">Responder a / Reply-To (opcional)</label>
                    <input
                      id="email-cfg-reply-to"
                      type="email"
                      className="form-input"
                      placeholder="operaciones@empresa.com"
                      value={replyTo}
                      onChange={(e) => setReplyTo(e.target.value)}
                      style={{ marginBottom: 0 }}
                    />
                  </div>
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" htmlFor="email-cfg-pass" style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                    <Key size={14} /> Contraseña / Contraseña de Aplicación {hasPassword ? '(dejar vacío para conservar)' : '*'}
                  </label>
                  <div style={{ position: 'relative' }}>
                    <input
                      id="email-cfg-pass"
                      type={showPassword ? 'text' : 'password'}
                      className="form-input"
                      placeholder={hasPassword ? '•••••••• (guardada cifrada AES-256-GCM)' : 'Ingresa tu contraseña o App Password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required={!hasPassword}
                      autoComplete="new-password"
                      style={{ marginBottom: 0, paddingRight: '2.6rem' }}
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                      onClick={() => setShowPassword((prev) => !prev)}
                      style={{
                        position: 'absolute',
                        right: '0.5rem',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--color-text-light)',
                        cursor: 'pointer',
                        padding: '0.25rem'
                      }}
                    >
                      {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                  <p style={{ margin: '0.35rem 0 0', fontSize: '0.73rem', color: 'var(--color-text-light)' }}>
                    Para Gmail, Outlook/365, Zoho o Yahoo con verificación en dos pasos, utiliza una <strong>Contraseña de Aplicación</strong>.
                  </p>
                </div>

                <div style={gridTwoCols}>
                  <div style={{ padding: '0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700, fontSize: '0.84rem', marginBottom: '0.65rem' }}>
                      <Server size={15} style={{ color: 'var(--color-primary)' }} /> Servidor Entrante (IMAP)
                    </div>
                    <div className="form-group" style={{ marginBottom: '0.6rem' }}>
                      <label className="form-label" htmlFor="imap-host" style={{ fontSize: '0.75rem' }}>Host IMAP *</label>
                      <input
                        id="imap-host"
                        type="text"
                        className="form-input"
                        value={imapHost}
                        onChange={(e) => { setImapHost(e.target.value); setPreset('custom'); }}
                        required
                        style={{ marginBottom: 0, fontSize: '0.85rem' }}
                      />
                    </div>
                    <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 80px', minWidth: '80px' }}>
                        <label className="form-label" htmlFor="imap-port" style={{ fontSize: '0.75rem' }}>Puerto</label>
                        <input
                          id="imap-port"
                          type="number"
                          className="form-input"
                          min={1}
                          max={65535}
                          value={imapPort}
                          onChange={(e) => setImapPort(e.target.value)}
                          required
                          style={{ marginBottom: 0, fontSize: '0.85rem' }}
                        />
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', marginTop: '1.15rem', cursor: 'pointer' }}>
                        <input type="checkbox" checked={imapSecure} onChange={(e) => setImapSecure(e.target.checked)} />
                        SSL / TLS
                      </label>
                    </div>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.74rem', marginTop: '0.55rem', cursor: 'pointer', color: 'var(--color-text-light)' }}>
                      <input type="checkbox" checked={!imapTlsReject} onChange={(e) => setImapTlsReject(!e.target.checked)} />
                      Permitir certificado TLS autofirmado
                    </label>
                  </div>

                  <div style={{ padding: '0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700, fontSize: '0.84rem', marginBottom: '0.65rem' }}>
                      <ShieldCheck size={15} style={{ color: 'var(--color-success)' }} /> Servidor Saliente (SMTP)
                    </div>
                    <div className="form-group" style={{ marginBottom: '0.6rem' }}>
                      <label className="form-label" htmlFor="smtp-host" style={{ fontSize: '0.75rem' }}>Host SMTP *</label>
                      <input
                        id="smtp-host"
                        type="text"
                        className="form-input"
                        value={smtpHost}
                        onChange={(e) => { setSmtpHost(e.target.value); setPreset('custom'); }}
                        required
                        style={{ marginBottom: 0, fontSize: '0.85rem' }}
                      />
                    </div>
                    <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 80px', minWidth: '80px' }}>
                        <label className="form-label" htmlFor="smtp-port" style={{ fontSize: '0.75rem' }}>Puerto</label>
                        <input
                          id="smtp-port"
                          type="number"
                          className="form-input"
                          min={1}
                          max={65535}
                          value={smtpPort}
                          onChange={(e) => setSmtpPort(e.target.value)}
                          required
                          style={{ marginBottom: 0, fontSize: '0.85rem' }}
                        />
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', marginTop: '1.15rem', cursor: 'pointer' }}>
                        <input type="checkbox" checked={smtpSecure} onChange={(e) => setSmtpSecure(e.target.checked)} />
                        SSL / TLS
                      </label>
                    </div>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.74rem', marginTop: '0.55rem', cursor: 'pointer', color: 'var(--color-text-light)' }}>
                      <input type="checkbox" checked={!smtpTlsReject} onChange={(e) => setSmtpTlsReject(!e.target.checked)} />
                      Permitir certificado TLS autofirmado
                    </label>
                  </div>
                </div>

                {/* Prueba real de envío SMTP */}
                <div style={{ padding: '0.85rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)', display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'flex-end' }}>
                  <div className="form-group" style={{ marginBottom: 0, flex: '1 1 220px', minWidth: 0 }}>
                    <label className="form-label" htmlFor="test-send-to" style={{ fontSize: '0.75rem' }}>Enviar correo de prueba real a:</label>
                    <input
                      id="test-send-to"
                      type="email"
                      className="form-input"
                      placeholder="prueba@empresa.com"
                      value={testEmailTarget}
                      onChange={(e) => setTestEmailTarget(e.target.value)}
                      style={{ marginBottom: 0, fontSize: '0.84rem' }}
                    />
                  </div>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={handleTestSend}
                    disabled={sendingTest || testing || saving}
                    style={{ fontSize: '0.8rem', padding: '0.45rem 0.85rem', whiteSpace: 'nowrap' }}
                  >
                    {sendingTest ? <RefreshCw size={15} className="spin" /> : <Send size={15} />}
                    {sendingTest ? 'Enviando...' : 'Enviar Prueba'}
                  </button>
                </div>

                {testResult && (
                  <div style={gridTwoCols}>
                    <div
                      style={{
                        padding: '0.7rem 0.85rem',
                        borderRadius: 'var(--radius)',
                        border: `1px solid ${testResult.imap?.ok ? 'var(--color-success)' : 'var(--color-danger)'}`,
                        backgroundColor: testResult.imap?.ok ? 'var(--color-success-bg)' : 'var(--color-danger-bg)',
                        fontSize: '0.8rem',
                        display: 'flex',
                        gap: '0.5rem',
                        alignItems: 'flex-start'
                      }}
                    >
                      {testResult.imap?.ok ? <CheckCircle2 size={16} style={{ color: 'var(--color-success)', flexShrink: 0, marginTop: '2px' }} /> : <AlertCircle size={16} style={{ color: 'var(--color-danger)', flexShrink: 0, marginTop: '2px' }} />}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700 }}>IMAP: {testResult.imap?.ok ? 'Conectado' : 'Error'}</div>
                        <div style={{ color: 'var(--color-text-light)', wordBreak: 'break-word' }}>
                          {testResult.imap?.ok
                            ? `${testResult.imap.mailboxes?.length || 0} carpeta(s) detectada(s)`
                            : (testResult.imap?.error || 'Sin respuesta')}
                        </div>
                      </div>
                    </div>

                    <div
                      style={{
                        padding: '0.7rem 0.85rem',
                        borderRadius: 'var(--radius)',
                        border: `1px solid ${testResult.smtp?.ok ? 'var(--color-success)' : 'var(--color-danger)'}`,
                        backgroundColor: testResult.smtp?.ok ? 'var(--color-success-bg)' : 'var(--color-danger-bg)',
                        fontSize: '0.8rem',
                        display: 'flex',
                        gap: '0.5rem',
                        alignItems: 'flex-start'
                      }}
                    >
                      {testResult.smtp?.ok ? <CheckCircle2 size={16} style={{ color: 'var(--color-success)', flexShrink: 0, marginTop: '2px' }} /> : <AlertCircle size={16} style={{ color: 'var(--color-danger)', flexShrink: 0, marginTop: '2px' }} />}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700 }}>SMTP: {testResult.smtp?.ok ? 'Verificado' : 'Error'}</div>
                        <div style={{ color: 'var(--color-text-light)', wordBreak: 'break-word' }}>
                          {testResult.smtp?.ok ? 'Listo para enviar cortes y movimientos' : (testResult.smtp?.error || 'Sin respuesta')}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}

            {/* ===================================== TAB 2: FIRMA Y PREFERENCIAS ===================================== */}
            {activeTab === 'signature' && (
              <>
                <div style={{ padding: '0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
                  <div style={{ fontWeight: 700, fontSize: '0.85rem', marginBottom: '0.65rem' }}>
                    Destinatarios Predeterminados (se usan si la plantilla no define propios)
                  </div>
                  <div style={gridTwoCols}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="default-to" style={{ fontSize: '0.75rem' }}>Para (separar con coma)</label>
                      <input id="default-to" type="text" className="form-input" placeholder="cliente@empresa.com" value={defaultTo} onChange={(e) => setDefaultTo(e.target.value)} style={{ marginBottom: 0, fontSize: '0.83rem' }} />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="default-cc" style={{ fontSize: '0.75rem' }}>CC (opcional)</label>
                      <input id="default-cc" type="text" className="form-input" placeholder="gerencia@empresa.com" value={defaultCc} onChange={(e) => setDefaultCc(e.target.value)} style={{ marginBottom: 0, fontSize: '0.83rem' }} />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="default-bcc" style={{ fontSize: '0.75rem' }}>CCO / Copia Oculta (opcional)</label>
                      <input id="default-bcc" type="text" className="form-input" placeholder="respaldo@empresa.com" value={defaultBcc} onChange={(e) => setDefaultBcc(e.target.value)} style={{ marginBottom: 0, fontSize: '0.83rem' }} />
                    </div>
                  </div>
                </div>

                <div style={{ padding: '0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
                  <div style={{ fontWeight: 700, fontSize: '0.85rem', marginBottom: '0.65rem' }}>
                    Preferencias de Bandeja IMAP y Envíos
                  </div>
                  <div style={gridTwoCols}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="pref-sent-folder" style={{ fontSize: '0.75rem' }}>Carpeta IMAP de Enviados (vacío = autodetección)</label>
                      <input id="pref-sent-folder" type="text" className="form-input" placeholder="Ej. INBOX.Sent o Sent" value={preferences.sentFolder} onChange={(e) => setPreferences((p) => ({ ...p, sentFolder: e.target.value }))} style={{ marginBottom: 0, fontSize: '0.83rem' }} />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="pref-trash-folder" style={{ fontSize: '0.75rem' }}>Carpeta IMAP de Papelera (vacío = autodetección)</label>
                      <input id="pref-trash-folder" type="text" className="form-input" placeholder="Ej. INBOX.Trash o Trash" value={preferences.trashFolder} onChange={(e) => setPreferences((p) => ({ ...p, trashFolder: e.target.value }))} style={{ marginBottom: 0, fontSize: '0.83rem' }} />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="pref-inbox-limit" style={{ fontSize: '0.75rem' }}>Mensajes a mostrar en Bandeja</label>
                      <select id="pref-inbox-limit" className="form-select" value={preferences.inboxLimit} onChange={(e) => setPreferences((p) => ({ ...p, inboxLimit: Number(e.target.value) }))} style={{ marginBottom: 0, fontSize: '0.83rem' }}>
                        <option value={15}>15 mensajes</option>
                        <option value={25}>25 mensajes</option>
                        <option value={30}>30 mensajes</option>
                        <option value={50}>50 mensajes</option>
                      </select>
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="pref-autorefresh" style={{ fontSize: '0.75rem' }}>Auto-actualizar Bandeja IMAP</label>
                      <select id="pref-autorefresh" className="form-select" value={preferences.autoRefreshMinutes} onChange={(e) => setPreferences((p) => ({ ...p, autoRefreshMinutes: Number(e.target.value) }))} style={{ marginBottom: 0, fontSize: '0.83rem' }}>
                        <option value={0}>Solo manual</option>
                        <option value={2}>Cada 2 minutos</option>
                        <option value={5}>Cada 5 minutos</option>
                        <option value={10}>Cada 10 minutos</option>
                      </select>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', cursor: 'pointer' }}>
                      <input type="checkbox" checked={preferences.saveToSent} onChange={(e) => setPreferences((p) => ({ ...p, saveToSent: e.target.checked }))} />
                      Guardar copia en Enviados (IMAP) por defecto
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', cursor: 'pointer' }}>
                      <input type="checkbox" checked={preferences.autoIncludeTable} onChange={(e) => setPreferences((p) => ({ ...p, autoIncludeTable: e.target.checked }))} />
                      Insertar tabla resumen del documento automáticamente al enviar
                    </label>
                  </div>
                </div>

                <div style={{ padding: '0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.65rem' }}>
                    <div style={{ fontWeight: 700, fontSize: '0.85rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                      {pushPermission === 'granted'
                        ? <BellRing size={15} style={{ color: 'var(--color-success)' }} />
                        : (pushPermission === 'denied'
                          ? <BellOff size={15} style={{ color: 'var(--color-danger)' }} />
                          : <Bell size={15} style={{ color: 'var(--color-primary)' }} />)}
                      Notificaciones de Escritorio y Push (Correo Recibido y No Enviado)
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <span className={`badge ${pushPermission === 'granted' ? 'badge-success' : (pushPermission === 'denied' ? 'badge-danger' : 'badge-gray')}`} style={{ fontSize: '0.71rem' }}>
                        {pushPermission === 'granted'
                          ? 'Escritorio Permitido'
                          : (pushPermission === 'denied'
                            ? 'Bloqueadas en navegador'
                            : (pushPermission === 'unsupported' ? 'No soportado' : 'Pendiente de permiso'))}
                      </span>
                      {pushPermission === 'default' && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={async () => {
                            const res = await requestPushNotificationPermission();
                            setPushPermission(res.permission);
                            if (res.permission === 'granted') {
                              toast.success('Notificaciones de escritorio activadas.');
                              notifyEmailConfigUpdated();
                              showSystemPushNotification({
                                title: 'Notificaciones de Escritorio activadas',
                                body: 'Recibirás avisos en Windows/Mac al llegar nuevos correos o si un envío falla.',
                                tag: 'inv-email-desktop-welcome',
                                data: { view: 'email', tab: 'inbox' },
                                playSound: preferences.pushSoundEnabled
                              });
                            } else if (res.permission === 'denied') {
                              toast.error('Permiso bloqueado. Habilita notificaciones en el candado de la barra de direcciones.');
                            }
                          }}
                          style={{ fontSize: '0.74rem', padding: '0.26rem 0.62rem', minHeight: '28px' }}
                        >
                          <BellRing size={13} /> Activar en Escritorio
                        </button>
                      )}
                      {pushPermission === 'granted' && (
                        <button
                          type="button"
                          className="btn btn-outline"
                          onClick={async () => {
                            const shown = await showSystemPushNotification({
                              title: 'Prueba de notificación de escritorio — Correo',
                              body: 'Las alertas de correo recibido y correo no enviado están funcionando en tu escritorio.',
                              tag: `inv-email-desktop-test-${Date.now()}`,
                              data: { view: 'email', tab: 'inbox' },
                              playSound: preferences.pushSoundEnabled
                            });
                            if (shown.shown) {
                              toast.success('Aviso enviado al escritorio. Si no ves el globo, verifica "No molestar" en Windows.');
                            } else {
                              toast.error('No se pudo mostrar la notificación en este navegador.');
                            }
                          }}
                          style={{ fontSize: '0.74rem', padding: '0.26rem 0.62rem', minHeight: '28px' }}
                        >
                          Probar en Escritorio
                        </button>
                      )}
                    </div>
                  </div>

                  <div style={gridTwoCols}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="pref-push-interval" style={{ fontSize: '0.75rem' }}>
                        Verificación de correos nuevos en segundo plano
                      </label>
                      <select
                        id="pref-push-interval"
                        className="form-select"
                        value={preferences.pushCheckIntervalMinutes}
                        onChange={(e) => setPreferences((p) => ({ ...p, pushCheckIntervalMinutes: Number(e.target.value) }))}
                        style={{ marginBottom: 0, fontSize: '0.83rem' }}
                      >
                        <option value={0.5}>Cada 30 segundos (tiempo real)</option>
                        <option value={1}>Cada 1 minuto (recomendado)</option>
                        <option value={2}>Cada 2 minutos</option>
                        <option value={5}>Cada 5 minutos</option>
                        <option value={10}>Cada 10 minutos</option>
                        <option value={0}>Desactivado</option>
                      </select>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '0.45rem' }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={preferences.pushNotifyIncoming}
                          onChange={(e) => setPreferences((p) => ({ ...p, pushNotifyIncoming: e.target.checked }))}
                        />
                        Notificar en escritorio al recibir nuevos correos en INBOX
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={preferences.pushNotifyFailed}
                          onChange={(e) => setPreferences((p) => ({ ...p, pushNotifyFailed: e.target.checked }))}
                        />
                        Notificar inmediatamente cuando un correo no se pueda enviar
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={preferences.pushSoundEnabled}
                          onChange={(e) => setPreferences((p) => ({ ...p, pushSoundEnabled: e.target.checked }))}
                        />
                        Reproducir tono de aviso al llegar correo o fallar un envío
                      </label>
                    </div>
                  </div>
                  <p style={{ margin: '0.55rem 0 0', fontSize: '0.72rem', color: 'var(--color-text-light)' }}>
                    <strong>Consejo Windows / Mac:</strong> si activaste el permiso pero no aparece el globo en la esquina del escritorio, verifica en <em>Configuración de Windows → Sistema → Notificaciones</em> que tu navegador (Chrome/Edge) tenga permisos activos y que el modo <em>No molestar / Asistente de concentración</em> esté apagado.
                  </p>
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">Firma Enriquecida (acepta formato, enlaces, logo/imagen y tablas)</label>
                  <RichEmailEditor
                    initialHtml={signatureHtml || sigInitialHtml}
                    resetKey={sigResetKey}
                    onChange={setSignatureHtml}
                    placeholder="Ej. Atentamente, Departamento de Operaciones — Cuarto Frío..."
                    minHeight={110}
                  />
                </div>
              </>
            )}

            {/* ===================================== TAB 3: PLANTILLAS ===================================== */}
            {activeTab === 'templates' && (
              <>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    {DOCUMENT_TEMPLATE_DEFS.map((def) => (
                      <button
                        key={def.key}
                        type="button"
                        onClick={() => setSelectedDocKey(def.key)}
                        className={`btn ${selectedDocDef.key === def.key ? 'btn-primary' : 'btn-outline'}`}
                        style={{ fontSize: '0.76rem', padding: '0.32rem 0.65rem' }}
                      >
                        {def.label}
                      </button>
                    ))}
                  </div>
                  <button type="button" className="btn btn-outline" onClick={resetSelectedTemplate} style={{ fontSize: '0.76rem', padding: '0.32rem 0.65rem' }}>
                    <RotateCcw size={13} /> Restaurar plantilla
                  </button>
                </div>

                <div style={{ padding: '0.95rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                  <div style={gridTwoCols}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" style={{ fontSize: '0.75rem' }}>Para (específico de este reporte)</label>
                      <input type="text" className="form-input" placeholder="Si se deja vacío usa el predeterminado" value={currentTpl.to || ''} onChange={(e) => updateTemplateField('to', e.target.value)} style={{ marginBottom: 0, fontSize: '0.82rem' }} />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" style={{ fontSize: '0.75rem' }}>CC</label>
                      <input type="text" className="form-input" value={currentTpl.cc || ''} onChange={(e) => updateTemplateField('cc', e.target.value)} style={{ marginBottom: 0, fontSize: '0.82rem' }} />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" style={{ fontSize: '0.75rem' }}>CCO</label>
                      <input type="text" className="form-input" value={currentTpl.bcc || ''} onChange={(e) => updateTemplateField('bcc', e.target.value)} style={{ marginBottom: 0, fontSize: '0.82rem' }} />
                    </div>
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Asunto de la plantilla</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder={selectedDocDef.defaultSubject}
                      value={currentTpl.subject || ''}
                      onChange={(e) => updateTemplateField('subject', e.target.value)}
                      style={{ marginBottom: 0, fontSize: '0.84rem' }}
                    />
                  </div>

                  <div>
                    <div style={{ fontSize: '0.73rem', color: 'var(--color-text-light)', marginBottom: '0.35rem' }}>
                      Variables disponibles (clic para agregar al mensaje):
                    </div>
                    <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                      {selectedDocDef.variables.map((v) => (
                        <button
                          key={v}
                          type="button"
                          className="btn btn-outline"
                          onClick={() => updateTemplateField('body', `${currentTpl.body ?? selectedDocDef.defaultBody} ${v}`)}
                          style={{ padding: '0.18rem 0.5rem', fontSize: '0.72rem', fontFamily: 'monospace' }}
                        >
                          {v}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Cuerpo de la plantilla</label>
                    <textarea
                      rows={6}
                      className="form-input"
                      placeholder={selectedDocDef.defaultBody}
                      value={currentTpl.body !== undefined ? currentTpl.body : ''}
                      onChange={(e) => updateTemplateField('body', e.target.value)}
                      style={{ marginBottom: 0, fontSize: '0.83rem', resize: 'vertical' }}
                    />
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.85rem', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.76rem', fontWeight: 600 }}>Adjuntos por defecto:</span>
                      {selectedDocDef.formats.map((fmt) => (
                        <label key={fmt.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.78rem', cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={activeFormats.includes(fmt.id)}
                            onChange={() => toggleTemplateFormat(fmt.id)}
                          />
                          {fmt.label}
                        </label>
                      ))}
                    </div>

                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.78rem', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={typeof currentTpl.includeTable === 'boolean' ? currentTpl.includeTable : preferences.autoIncludeTable}
                        onChange={(e) => updateTemplateField('includeTable', e.target.checked)}
                      />
                      Incluir tabla resumen en el cuerpo automáticamente
                    </label>
                  </div>
                </div>
              </>
            )}

            {/* ===================================== TAB 4: CONTACTOS ===================================== */}
            {activeTab === 'contacts' && (
              <>
                <div style={{ padding: '0.85rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)', display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ fontSize: '0.78rem', color: 'var(--color-text-light)', flex: '1 1 220px', minWidth: 0 }}>
                    Importa automáticamente contactos de <strong>Enviados y Recibidos</strong> priorizando los dominios <strong>@somoscmi.com</strong> y <strong>@sipesv.com</strong>.
                  </div>
                  <button
                    type="button"
                    className="btn btn-outline"
                    disabled={syncingContacts || !hasPassword}
                    onClick={handleSyncContactsFromMailbox}
                    style={{ padding: '0.45rem 0.85rem', fontSize: '0.78rem', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}
                  >
                    <RefreshCw size={14} className={syncingContacts ? 'spin' : ''} />
                    {syncingContacts ? 'Sincronizando buzón...' : 'Importar de Enviados y Recibidos'}
                  </button>
                </div>

                <div style={{ padding: '0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)', display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'flex-end' }}>
                  <div className="form-group" style={{ marginBottom: 0, flex: '1 1 160px', minWidth: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Nombre</label>
                    <input type="text" className="form-input" placeholder="Ej. Contabilidad Avícola" value={newContactName} onChange={(e) => setNewContactName(e.target.value)} style={{ marginBottom: 0, fontSize: '0.83rem' }} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0, flex: '1 1 190px', minWidth: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Correo *</label>
                    <input type="email" className="form-input" placeholder="correo@cliente.com" value={newContactEmail} onChange={(e) => setNewContactEmail(e.target.value)} style={{ marginBottom: 0, fontSize: '0.83rem' }} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0, flex: '0 1 140px', minWidth: '120px' }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Categoría</label>
                    <select className="form-select" value={newContactCategory} onChange={(e) => setNewContactCategory(e.target.value)} style={{ marginBottom: 0, fontSize: '0.83rem' }}>
                      {CONTACT_CATEGORIES.map((cat) => <option key={cat} value={cat}>{cat}</option>)}
                    </select>
                  </div>
                  <button type="button" className="btn btn-primary" onClick={handleAddContact} style={{ padding: '0.48rem 0.85rem', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                    <Plus size={15} /> Agregar
                  </button>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' }}>
                  {[
                    { id: 'all', label: `Todos (${contactDomainCounts.all})` },
                    { id: 'somoscmi', label: `@somoscmi.com (${contactDomainCounts.somoscmi})` },
                    { id: 'sipesv', label: `@sipesv.com (${contactDomainCounts.sipesv})` },
                    { id: 'other', label: `Otros (${contactDomainCounts.other})` }
                  ].map((pill) => (
                    <button
                      key={pill.id}
                      type="button"
                      className={`btn ${contactDomainFilter === pill.id ? 'btn-primary' : 'btn-outline'}`}
                      onClick={() => setContactDomainFilter(pill.id)}
                      style={{ padding: '0.25rem 0.65rem', fontSize: '0.74rem', minHeight: '28px' }}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>

                <div style={{ position: 'relative' }}>
                  <Search size={15} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)' }} />
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Buscar contacto por nombre, correo, dominio o categoría..."
                    value={contactSearch}
                    onChange={(e) => setContactSearch(e.target.value)}
                    style={{ paddingLeft: '2.2rem', marginBottom: 0, fontSize: '0.83rem' }}
                  />
                </div>

                {filteredContacts.length === 0 ? (
                  <div style={{ padding: '1.5rem', textAlign: 'center', fontSize: '0.84rem', color: 'var(--color-text-light)', border: '1px dashed var(--color-border)', borderRadius: 'var(--radius)' }}>
                    No hay contactos registrados en esta vista.
                  </div>
                ) : (
                  <div className="table-container" style={{ maxHeight: '360px', overflowY: 'auto' }}>
                    <table>
                      <thead>
                        <tr>
                          <th>Nombre</th>
                          <th>Correo</th>
                          <th>Categoría</th>
                          <th style={{ width: '56px' }}></th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredContacts.map((c) => (
                          <tr key={c.id || c.email}>
                            <td style={{ fontWeight: 600 }}>{c.name}</td>
                            <td style={{ fontSize: '0.82rem' }}>{c.email}</td>
                            <td><span className="badge badge-gray">{c.category || 'Cliente'}</span></td>
                            <td>
                              <button
                                type="button"
                                className="btn btn-outline"
                                aria-label={`Eliminar contacto ${c.email}`}
                                onClick={() => setContacts((prev) => prev.filter((item) => item.email !== c.email))}
                                style={{ padding: '0.25rem 0.4rem', color: 'var(--color-danger)' }}
                              >
                                <Trash2 size={14} />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {/* ===================================== TAB 5: POLÍTICAS GLOBALES (ADMIN) ===================================== */}
            {activeTab === 'global' && isAdmin && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
                <div style={{ padding: '0.85rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)', fontSize: '0.8rem', color: 'var(--color-text-light)' }}>
                  Estas políticas aplican a <strong>todos los usuarios</strong> del sistema al configurar nuevas cuentas o enviar correos IMAP/SMTP.
                </div>

                <div style={gridTwoCols}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Host IMAP por defecto</label>
                    <input type="text" className="form-input" value={globalSettings.defaultImapHost} onChange={(e) => setGlobalSettings((g) => ({ ...g, defaultImapHost: e.target.value }))} style={{ marginBottom: 0 }} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Puerto IMAP por defecto</label>
                    <input type="number" min={1} max={65535} className="form-input" value={globalSettings.defaultImapPort} onChange={(e) => setGlobalSettings((g) => ({ ...g, defaultImapPort: Number(e.target.value) || 993 }))} style={{ marginBottom: 0 }} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Host SMTP por defecto</label>
                    <input type="text" className="form-input" value={globalSettings.defaultSmtpHost} onChange={(e) => setGlobalSettings((g) => ({ ...g, defaultSmtpHost: e.target.value }))} style={{ marginBottom: 0 }} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Puerto SMTP por defecto</label>
                    <input type="number" min={1} max={65535} className="form-input" value={globalSettings.defaultSmtpPort} onChange={(e) => setGlobalSettings((g) => ({ ...g, defaultSmtpPort: Number(e.target.value) || 465 }))} style={{ marginBottom: 0 }} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Tamaño máximo total de adjuntos (1–10 MB)</label>
                    <input type="number" min={1} max={10} className="form-input" value={globalSettings.maxAttachmentMb} onChange={(e) => setGlobalSettings((g) => ({ ...g, maxAttachmentMb: Math.min(10, Math.max(1, Number(e.target.value) || 10)) }))} style={{ marginBottom: 0 }} />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Máximo de archivos adjuntos (1–10)</label>
                    <input type="number" min={1} max={10} className="form-input" value={globalSettings.maxAttachmentsCount} onChange={(e) => setGlobalSettings((g) => ({ ...g, maxAttachmentsCount: Math.min(10, Math.max(1, Number(e.target.value) || 10)) }))} style={{ marginBottom: 0 }} />
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', cursor: 'pointer' }}>
                    <input type="checkbox" checked={globalSettings.allowInlineImages} onChange={(e) => setGlobalSettings((g) => ({ ...g, allowInlineImages: e.target.checked }))} />
                    Permitir imágenes incrustadas (inline CID)
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', cursor: 'pointer' }}>
                    <input type="checkbox" checked={globalSettings.defaultSaveToSent} onChange={(e) => setGlobalSettings((g) => ({ ...g, defaultSaveToSent: e.target.checked }))} />
                    Guardar en Enviados por defecto
                  </label>
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" style={{ fontSize: '0.75rem' }}>Dominios destinatarios permitidos (separados por coma; vacío = todos)</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Ej. empresa.com, cliente.com.sv"
                    value={domainsInput}
                    onChange={(e) => setDomainsInput(e.target.value)}
                    style={{ marginBottom: 0 }}
                  />
                </div>

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" style={{ fontSize: '0.75rem' }}>Firma corporativa predeterminada (si el usuario no ha definido firma propia)</label>
                  <RichEmailEditor
                    initialHtml={globalSettings.defaultSignatureHtml || globalSigInitialHtml}
                    resetKey={globalSigResetKey}
                    onChange={(html) => setGlobalSettings((g) => ({ ...g, defaultSignatureHtml: html }))}
                    placeholder="Firma institucional opcional..."
                    minHeight={100}
                  />
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleSaveGlobalSettings}
                    disabled={savingGlobal}
                  >
                    {savingGlobal ? <RefreshCw size={15} className="spin" /> : <Save size={15} />}
                    {savingGlobal ? 'Guardando...' : 'Guardar Políticas Globales'}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Footer de acciones de cuenta / usuario */}
      <div
        className={embedded ? '' : 'modal-shell-footer'}
        style={{
          padding: embedded ? '0.85rem 1rem' : '0.9rem 1.35rem',
          borderTop: '1px solid var(--color-border)',
          backgroundColor: 'var(--color-surface)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.6rem'
        }}
      >
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {hasPassword && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={handleDisconnect}
              disabled={saving || testing || sendingTest}
              style={{ fontSize: '0.8rem', padding: '0.42rem 0.8rem' }}
            >
              <Trash2 size={15} /> Desconectar
            </button>
          )}
          <button
            type="button"
            className="btn btn-outline"
            onClick={handleTestConnection}
            disabled={saving || testing || loading}
            style={{ fontSize: '0.8rem', padding: '0.42rem 0.8rem' }}
          >
            <RefreshCw size={15} className={testing ? 'spin' : ''} /> {testing ? 'Probando...' : 'Probar IMAP y SMTP'}
          </button>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {!embedded && onClose && (
            <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving || testing}>
              Cancelar
            </button>
          )}
          {activeTab !== 'global' && (
            <button type="submit" className="btn btn-primary" disabled={saving || testing || loading}>
              <Save size={16} /> {saving ? 'Guardando...' : 'Guardar Configuración'}
            </button>
          )}
        </div>
      </div>
    </form>
  );
};

export default EmailSettingsPanel;
