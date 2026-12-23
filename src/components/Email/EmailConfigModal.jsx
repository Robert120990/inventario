import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Mail, Server, Key, Save, X, CheckCircle2, AlertCircle,
  RefreshCw, Eye, EyeOff, Trash2, ShieldCheck
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { confirmAction } from '../Common/ConfirmDialog';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const getAuthHeaders = (includeJson = true) => {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('inv_token') : null;
  return {
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
};

const MAIL_PRESETS = [
  {
    id: 'cpanel',
    label: 'cPanel / Bluehost',
    imap_host: 'box5644.bluehost.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'box5644.bluehost.com',
    smtp_port: 465,
    smtp_secure: true
  },
  {
    id: 'gmail',
    label: 'Gmail',
    imap_host: 'imap.gmail.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.gmail.com',
    smtp_port: 465,
    smtp_secure: true
  },
  {
    id: 'outlook',
    label: 'Outlook / 365',
    imap_host: 'outlook.office365.com',
    imap_port: 993,
    imap_secure: true,
    smtp_host: 'smtp.office365.com',
    smtp_port: 587,
    smtp_secure: false
  },
  {
    id: 'custom',
    label: 'Personalizado'
  }
];

const detectPreset = (imapHost, smtpHost) => {
  const found = MAIL_PRESETS.find(
    (p) => p.imap_host && p.imap_host.toLowerCase() === String(imapHost || '').toLowerCase() &&
      p.smtp_host.toLowerCase() === String(smtpHost || '').toLowerCase()
  );
  return found ? found.id : 'custom';
};

const EmailConfigModal = ({ isOpen = true, onClose, onSaved }) => {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [hasPassword, setHasPassword] = useState(false);
  const [imapHost, setImapHost] = useState('box5644.bluehost.com');
  const [imapPort, setImapPort] = useState(993);
  const [imapSecure, setImapSecure] = useState(true);
  const [smtpHost, setSmtpHost] = useState('box5644.bluehost.com');
  const [smtpPort, setSmtpPort] = useState(465);
  const [smtpSecure, setSmtpSecure] = useState(true);
  const [defaultTo, setDefaultTo] = useState('');
  const [defaultCc, setDefaultCc] = useState('');
  const [signature, setSignature] = useState('');
  const [preset, setPreset] = useState('cpanel');
  const [loading, setLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/email/config`, {
        headers: getAuthHeaders(false)
      });
      if (!res.ok) return;
      const data = await res.json();
      setEmail(data.email || '');
      setDisplayName(data.display_name || '');
      setImapHost(data.imap_host || 'box5644.bluehost.com');
      setImapPort(Number(data.imap_port || 993));
      setImapSecure(data.imap_secure !== false);
      setSmtpHost(data.smtp_host || 'box5644.bluehost.com');
      setSmtpPort(Number(data.smtp_port || 465));
      setSmtpSecure(data.smtp_secure !== false);
      setDefaultTo(data.default_to || '');
      setDefaultCc(data.default_cc || '');
      setSignature(data.signature || '');
      setHasPassword(Boolean(data.hasPassword));
      setPreset(detectPreset(data.imap_host, data.smtp_host));
    } catch (err) {
      console.error('Error al cargar configuración de correo:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setPassword('');
    setShowPassword(false);
    setTestResult(null);
    loadConfig();
  }, [isOpen, loadConfig]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKey = (e) => {
      if (e.key === 'Escape' && !saving && !testing) {
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, saving, testing, onClose]);

  if (!isOpen) return null;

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
      const res = await fetch(`${API_BASE_URL}/api/email/test`, {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          email: email.trim(),
          password: password || undefined,
          imap_host: imapHost.trim(),
          imap_port: Number(imapPort) || 993,
          imap_secure: imapSecure,
          smtp_host: smtpHost.trim(),
          smtp_port: Number(smtpPort) || 465,
          smtp_secure: smtpSecure
        })
      });
      const data = await res.json();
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

  const handleSave = async (e) => {
    e.preventDefault();
    if (!email.trim()) {
      toast.error('El correo electrónico es obligatorio.');
      return;
    }
    if (!password && !hasPassword) {
      toast.error('Ingresa la contraseña o contraseña de aplicación.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/email/config`, {
        method: 'POST',
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          email: email.trim(),
          display_name: displayName.trim(),
          password: password || undefined,
          imap_host: imapHost.trim(),
          imap_port: Number(imapPort) || 993,
          imap_secure: imapSecure,
          smtp_host: smtpHost.trim(),
          smtp_port: Number(smtpPort) || 465,
          smtp_secure: smtpSecure,
          default_to: defaultTo.trim(),
          default_cc: defaultCc.trim(),
          signature
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        toast.error(data.error || 'Error al guardar la configuración de correo.');
        return;
      }
      toast.success('Configuración IMAP/SMTP guardada con éxito.');
      setHasPassword(true);
      setPassword('');
      onSaved?.(data.config);
      onClose?.();
    } catch {
      toast.error('Error de red al guardar la configuración.');
    } finally {
      setSaving(false);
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
      const res = await fetch(`${API_BASE_URL}/api/email/config`, {
        method: 'DELETE',
        headers: getAuthHeaders(false)
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        toast.error(data.error || 'No se pudo desconectar la cuenta.');
        return;
      }
      toast.success('Cuenta de correo desconectada.');
      onSaved?.({ isConfigured: false, email: '' });
      onClose?.();
    } catch {
      toast.error('Error de red al desconectar la cuenta.');
    }
  };

  const gridTwoCols = {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
    gap: '0.85rem'
  };

  return createPortal(
    <div
      className="modal-overlay"
      onClick={() => { if (!saving && !testing) onClose?.(); }}
      style={{ zIndex: 1350 }}
    >
      <div
        className="modal-content modal-shell-flex"
        role="dialog"
        aria-modal="true"
        aria-labelledby="email-config-modal-title"
        style={{
          maxWidth: '720px',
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
                background: 'var(--color-primary)',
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
              <h2 id="email-config-modal-title" style={{ margin: 0, fontSize: '1.08rem', fontWeight: 700 }}>
                Configuración de Correo IMAP y SMTP
              </h2>
              <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--color-text-light)' }}>
                Conecta tu cuenta corporativa cifrada (AES-256-GCM) para recibir correos y enviar cortes y movimientos.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-outline"
            onClick={onClose}
            disabled={saving || testing}
            aria-label="Cerrar configuración de correo"
            style={{ padding: '0.4rem', minWidth: '36px', minHeight: '36px' }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <div className="modal-shell-body" style={{ padding: '1.15rem 1.35rem', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {loading ? (
              <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
                <RefreshCw size={22} className="spin" style={{ marginBottom: '0.5rem' }} />
                <div>Cargando configuración...</div>
              </div>
            ) : (
              <>
                {/* Presets rápidos */}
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

                {/* Credenciales */}
                <div style={gridTwoCols}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="email-cfg-addr">Correo Electrónico *</label>
                    <input
                      id="email-cfg-addr"
                      type="email"
                      className="form-input"
                      placeholder="usuario@empresa.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                      style={{ marginBottom: 0 }}
                    />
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

                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" htmlFor="email-cfg-pass" style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                    <Key size={14} /> Contraseña / Contraseña de Aplicación {hasPassword ? '(dejar vacío para conservar)' : '*'}
                  </label>
                  <div style={{ position: 'relative' }}>
                    <input
                      id="email-cfg-pass"
                      type={showPassword ? 'text' : 'password'}
                      className="form-input"
                      placeholder={hasPassword ? '•••••••• (guardada cifrada)' : 'Ingresa tu contraseña o App Password'}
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
                    Para Gmail o Microsoft 365 con verificación en dos pasos, utiliza una <strong>Contraseña de Aplicación</strong>.
                  </p>
                </div>

                {/* IMAP & SMTP Side-by-Side */}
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
                        <input
                          type="checkbox"
                          checked={imapSecure}
                          onChange={(e) => setImapSecure(e.target.checked)}
                        />
                        SSL / TLS
                      </label>
                    </div>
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
                        <input
                          type="checkbox"
                          checked={smtpSecure}
                          onChange={(e) => setSmtpSecure(e.target.checked)}
                        />
                        SSL / TLS
                      </label>
                    </div>
                  </div>
                </div>

                {/* Valores predeterminados para envíos */}
                <div style={{ padding: '0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
                  <div style={{ fontWeight: 700, fontSize: '0.84rem', marginBottom: '0.65rem' }}>
                    Destinatarios y Firma Predeterminada (para Cortes y Movimientos)
                  </div>
                  <div style={gridTwoCols}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="default-to" style={{ fontSize: '0.75rem' }}>Para (separar con coma)</label>
                      <input
                        id="default-to"
                        type="text"
                        className="form-input"
                        placeholder="cliente@empresa.com, contabilidad@empresa.com"
                        value={defaultTo}
                        onChange={(e) => setDefaultTo(e.target.value)}
                        style={{ marginBottom: 0, fontSize: '0.83rem' }}
                      />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label" htmlFor="default-cc" style={{ fontSize: '0.75rem' }}>CC (opcional)</label>
                      <input
                        id="default-cc"
                        type="text"
                        className="form-input"
                        placeholder="gerencia@empresa.com"
                        value={defaultCc}
                        onChange={(e) => setDefaultCc(e.target.value)}
                        style={{ marginBottom: 0, fontSize: '0.83rem' }}
                      />
                    </div>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0, marginTop: '0.65rem' }}>
                    <label className="form-label" htmlFor="email-signature" style={{ fontSize: '0.75rem' }}>Firma de Correo</label>
                    <textarea
                      id="email-signature"
                      rows={2}
                      className="form-input"
                      placeholder="Ej. Atentamente, Departamento de Operaciones - Cuarto Frío"
                      value={signature}
                      onChange={(e) => setSignature(e.target.value)}
                      style={{ marginBottom: 0, fontSize: '0.83rem' }}
                    />
                  </div>
                </div>

                {/* Resultados de prueba IMAP y SMTP */}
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
          </div>

          {/* Footer */}
          <div
            className="modal-shell-footer"
            style={{
              padding: '0.9rem 1.35rem',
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
                  disabled={saving || testing}
                  style={{ fontSize: '0.82rem', padding: '0.45rem 0.85rem' }}
                >
                  <Trash2 size={15} /> Desconectar
                </button>
              )}
              <button
                type="button"
                className="btn btn-outline"
                onClick={handleTestConnection}
                disabled={saving || testing || loading}
                style={{ fontSize: '0.82rem', padding: '0.45rem 0.85rem' }}
              >
                <RefreshCw size={15} className={testing ? 'spin' : ''} /> {testing ? 'Probando...' : 'Probar IMAP y SMTP'}
              </button>
            </div>

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-outline" onClick={onClose} disabled={saving || testing}>
                Cancelar
              </button>
              <button type="submit" className="btn btn-primary" disabled={saving || testing || loading}>
                <Save size={16} /> {saving ? 'Guardando...' : 'Guardar Configuración'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

export default EmailConfigModal;
