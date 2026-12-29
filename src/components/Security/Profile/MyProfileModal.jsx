import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  X, Key, ShieldCheck, Monitor, Smartphone, RefreshCw, LogOut,
  Eye, EyeOff, Mail, User, CheckCircle2, Trash2
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { useInventory, apiFetch } from '../../../context/InventoryContext';
import { confirmAction } from '../../Common/ConfirmDialog';
import { safeReadJson } from '../../../utils/emailSettingsUtils';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const describeUserAgent = (ua = '') => {
  const s = String(ua || '');
  const isMobile = /android|iphone|ipad|ipod|mobile/i.test(s);
  let browser = 'Navegador Web';
  if (/edg\//i.test(s)) browser = 'Microsoft Edge';
  else if (/chrome\//i.test(s) && !/edg\//i.test(s)) browser = 'Google Chrome';
  else if (/firefox\//i.test(s)) browser = 'Mozilla Firefox';
  else if (/safari\//i.test(s) && !/chrome\//i.test(s)) browser = 'Safari';

  let os = 'Equipo';
  if (/windows/i.test(s)) os = 'Windows';
  else if (/android/i.test(s)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(s)) os = 'iOS';
  else if (/mac os x|macintosh/i.test(s)) os = 'macOS';
  else if (/linux/i.test(s)) os = 'Linux';

  return { isMobile, label: `${browser} en ${os}` };
};

const MyProfileModal = ({ isOpen, onClose }) => {
  const { currentUser, ensureOnlineForSensitiveAction } = useInventory();
  const [activeTab, setActiveTab] = useState('password'); // 'password' | 'sessions'

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [revokeOthersOnChange, setRevokeOthersOnChange] = useState(true);
  const [showPasswords, setShowPasswords] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);

  const [sessions, setSessions] = useState([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [revokingId, setRevokingId] = useState(null);

  const loadMySessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/auth/me/sessions`);
      const data = await safeReadJson(res, 'No se pudieron cargar tus sesiones activas.');
      if (!res.ok) {
        toast.error(data.error || 'No se pudieron cargar tus sesiones activas.');
        return;
      }
      setSessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch {
      toast.error('Error de conexión al consultar sesiones.');
    } finally {
      setLoadingSessions(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return undefined;
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowPasswords(false);
    loadMySessions();

    const handleKey = (e) => {
      if (e.key === 'Escape' && !savingPassword) onClose?.();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, savingPassword, onClose, loadMySessions]);

  if (!isOpen || !currentUser) return null;

  const passwordStrength = (() => {
    if (!newPassword) return { label: '', color: 'var(--color-text-light)', score: 0 };
    let score = 0;
    if (newPassword.length >= 8) score += 1;
    if (newPassword.length >= 12) score += 1;
    if (/[A-Z]/.test(newPassword) && /[a-z]/.test(newPassword)) score += 1;
    if (/\d/.test(newPassword)) score += 1;
    if (/[^a-zA-Z0-9]/.test(newPassword)) score += 1;
    if (score <= 2) return { label: 'Débil', color: 'var(--color-danger)', score };
    if (score === 3) return { label: 'Media', color: 'var(--color-warning)', score };
    return { label: 'Fuerte', color: 'var(--color-success)', score };
  })();

  const handlePasswordSubmit = async (e) => {
    e.preventDefault();
    const guard = ensureOnlineForSensitiveAction('cambiar contraseña');
    if (!guard.allowed) {
      toast.error(guard.message);
      return;
    }
    if (!currentPassword.trim() || !newPassword.trim()) {
      toast.error('Completa tu contraseña actual y la nueva contraseña.');
      return;
    }
    if (newPassword.trim().length < 8) {
      toast.error('La nueva contraseña debe tener al menos 8 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('La confirmación no coincide con la nueva contraseña.');
      return;
    }

    setSavingPassword(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/auth/me/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword,
          newPassword,
          revokeOtherSessions: revokeOthersOnChange
        })
      });
      const data = await safeReadJson(res, 'No se pudo actualizar tu contraseña.');
      if (!res.ok || !data.success) {
        toast.error(data.error || 'No se pudo actualizar tu contraseña.');
        return;
      }
      toast.success(
        data.revokedOtherSessions > 0
          ? `Contraseña actualizada y ${data.revokedOtherSessions} otra(s) sesión(es) cerrada(s).`
          : 'Tu contraseña se actualizó correctamente.'
      );
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      loadMySessions();
    } catch {
      toast.error('Error de conexión al actualizar la contraseña.');
    } finally {
      setSavingPassword(false);
    }
  };

  const handleRevokeSession = async (sessionId) => {
    const guard = ensureOnlineForSensitiveAction('cerrar sesión remota');
    if (!guard.allowed) {
      toast.error(guard.message);
      return;
    }
    const ok = await confirmAction({
      title: 'Cerrar sesión remota',
      message: '¿Deseas desconectar este dispositivo ahora?',
      confirmLabel: 'Desconectar',
      cancelLabel: 'Cancelar',
      variant: 'danger'
    });
    if (!ok) return;

    setRevokingId(sessionId);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/auth/me/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE'
      });
      const data = await safeReadJson(res, 'No se pudo cerrar la sesión.');
      if (!res.ok) {
        toast.error(data.error || 'No se pudo cerrar la sesión.');
        return;
      }
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      toast.success('Sesión desconectada.');
    } catch {
      toast.error('Error de conexión al desconectar sesión.');
    } finally {
      setRevokingId(null);
    }
  };

  const handleRevokeAllOthers = async () => {
    const guard = ensureOnlineForSensitiveAction('cerrar todas las demás sesiones activas');
    if (!guard.allowed) {
      toast.error(guard.message);
      return;
    }
    const otherCount = sessions.filter((s) => !s.isCurrent).length;
    if (otherCount === 0) return;

    const ok = await confirmAction({
      title: 'Cerrar todas las demás sesiones',
      message: `Se desconectarán ${otherCount} sesión(es) abierta(s) en otros dispositivos. Tu sesión actual permanecerá activa.`,
      confirmLabel: 'Cerrar otras sesiones',
      cancelLabel: 'Cancelar',
      variant: 'danger'
    });
    if (!ok) return;

    setRevokingId('all-others');
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/auth/me/sessions/others`, {
        method: 'DELETE'
      });
      const data = await safeReadJson(res, 'No se pudieron cerrar las demás sesiones.');
      if (!res.ok) {
        toast.error(data.error || 'No se pudieron cerrar las demás sesiones.');
        return;
      }
      setSessions((prev) => prev.filter((s) => s.isCurrent));
      toast.success(`Se cerraron ${data.closedCount || otherCount} sesión(es) en otros dispositivos.`);
    } catch {
      toast.error('Error de conexión al cerrar las demás sesiones.');
    } finally {
      setRevokingId(null);
    }
  };

  const otherSessionsCount = sessions.filter((s) => !s.isCurrent).length;

  return createPortal(
    <div
      className="modal-overlay"
      onClick={() => { if (!savingPassword) onClose?.(); }}
      style={{ zIndex: 1380 }}
    >
      <div
        className="modal-content modal-shell-flex"
        role="dialog"
        aria-modal="true"
        aria-labelledby="my-profile-title"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '640px',
          width: '96%',
          maxHeight: '92vh',
          padding: 0,
          backgroundColor: 'var(--color-card)',
          borderRadius: 'var(--radius-xl)',
          border: '1px solid var(--color-border)'
        }}
      >
        <div
          className="modal-shell-header"
          style={{
            padding: '1rem 1.25rem',
            borderBottom: '1px solid var(--color-border)',
            backgroundColor: 'var(--color-surface)',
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
                borderRadius: '50%',
                background: 'var(--color-primary)',
                color: 'var(--color-on-primary, #fff)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 700,
                fontSize: '1rem',
                flexShrink: 0
              }}
            >
              {(currentUser.username || 'U').charAt(0).toUpperCase()}
            </div>
            <div style={{ minWidth: 0 }}>
              <h2 id="my-profile-title" style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>
                Mi Perfil y Seguridad
              </h2>
              <div style={{ fontSize: '0.76rem', color: 'var(--color-text-light)', display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}>
                  <User size={12} /> {currentUser.username}
                </span>
                {currentUser.email && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}>
                    · <Mail size={12} /> {currentUser.email}
                  </span>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-outline"
            onClick={onClose}
            disabled={savingPassword}
            aria-label="Cerrar Mi Perfil"
            style={{ padding: '0.38rem', minWidth: '36px', minHeight: '36px' }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Pestañas */}
        <div style={{ padding: '0.7rem 1.25rem 0', borderBottom: '1px solid var(--color-border)', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn ${activeTab === 'password' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setActiveTab('password')}
            style={{ fontSize: '0.8rem', padding: '0.38rem 0.85rem', marginBottom: '0.65rem' }}
          >
            <Key size={14} /> Cambiar Contraseña
          </button>
          <button
            type="button"
            className={`btn ${activeTab === 'sessions' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => { setActiveTab('sessions'); loadMySessions(); }}
            style={{ fontSize: '0.8rem', padding: '0.38rem 0.85rem', marginBottom: '0.65rem' }}
          >
            <ShieldCheck size={14} /> Mis Sesiones ({sessions.length})
          </button>
        </div>

        <div className="modal-scroll-body" style={{ padding: '1.15rem 1.25rem' }}>
          {activeTab === 'password' ? (
            <form onSubmit={handlePasswordSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div
                style={{
                  padding: '0.7rem 0.9rem',
                  borderRadius: 'var(--radius)',
                  backgroundColor: 'var(--color-surface)',
                  border: '1px solid var(--color-border)',
                  fontSize: '0.78rem',
                  color: 'var(--color-text-light)'
                }}
              >
                <div><strong>Rol asignado:</strong> {currentUser.roleName || currentUser.role}</div>
                {currentUser.email && <div><strong>Correo de acceso:</strong> {currentUser.email}</div>}
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="prof-current-pass">Contraseña actual *</label>
                <div style={{ position: 'relative' }}>
                  <input
                    id="prof-current-pass"
                    type={showPasswords ? 'text' : 'password'}
                    className="form-input"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    autoComplete="current-password"
                    required
                    style={{ marginBottom: 0, paddingRight: '2.5rem' }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPasswords((v) => !v)}
                    aria-label="Mostrar u ocultar contraseñas"
                    style={{ position: 'absolute', right: '0.6rem', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--color-text-light)', cursor: 'pointer' }}
                  >
                    {showPasswords ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="prof-new-pass">Nueva contraseña (mín. 8 caracteres) *</label>
                <input
                  id="prof-new-pass"
                  type={showPasswords ? 'text' : 'password'}
                  className="form-input"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                  style={{ marginBottom: 0 }}
                />
                {newPassword && (
                  <div style={{ fontSize: '0.74rem', marginTop: '0.3rem', color: passwordStrength.color, fontWeight: 600 }}>
                    Seguridad estimada: {passwordStrength.label}
                  </div>
                )}
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="prof-confirm-pass">Confirmar nueva contraseña *</label>
                <input
                  id="prof-confirm-pass"
                  type={showPasswords ? 'text' : 'password'}
                  className="form-input"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                  style={{ marginBottom: 0 }}
                />
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={revokeOthersOnChange}
                  onChange={(e) => setRevokeOthersOnChange(e.target.checked)}
                />
                <span>Cerrar automáticamente mis otras sesiones abiertas en otros dispositivos</span>
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '0.25rem' }}>
                <button type="button" className="btn btn-outline" onClick={onClose} disabled={savingPassword}>
                  Cancelar
                </button>
                <button type="submit" className="btn btn-primary" disabled={savingPassword}>
                  {savingPassword ? <RefreshCw size={15} className="spin" /> : <CheckCircle2 size={15} />}
                  {savingPassword ? 'Actualizando...' : 'Actualizar Contraseña'}
                </button>
              </div>
            </form>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.82rem', color: 'var(--color-text-light)' }}>
                  Dispositivos donde tu cuenta tiene sesión activa:
                </span>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={loadMySessions}
                    disabled={loadingSessions}
                    style={{ fontSize: '0.76rem', padding: '0.3rem 0.65rem' }}
                  >
                    <RefreshCw size={13} className={loadingSessions ? 'spin' : ''} /> Actualizar
                  </button>
                  {otherSessionsCount > 0 && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={revokingId === 'all-others'}
                      onClick={handleRevokeAllOthers}
                      style={{ fontSize: '0.76rem', padding: '0.3rem 0.68rem' }}
                    >
                      <LogOut size={13} /> Cerrar otras ({otherSessionsCount})
                    </button>
                  )}
                </div>
              </div>

              {loadingSessions ? (
                <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-light)' }}>
                  <RefreshCw size={20} className="spin" /> Consultando sesiones...
                </div>
              ) : sessions.length === 0 ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--color-text-light)', fontSize: '0.85rem' }}>
                  No se encontraron sesiones activas registradas.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                  {sessions.map((s) => {
                    const info = describeUserAgent(s.user_agent);
                    return (
                      <div
                        key={s.id}
                        style={{
                          padding: '0.75rem 0.9rem',
                          borderRadius: 'var(--radius)',
                          border: s.isCurrent ? '1px solid rgba(0, 135, 68, 0.4)' : '1px solid var(--color-border)',
                          backgroundColor: s.isCurrent ? 'rgba(0, 135, 68, 0.06)' : 'var(--color-surface)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.75rem',
                          flexWrap: 'wrap'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.65rem', minWidth: 0, flex: '1 1 220px' }}>
                          <span style={{ color: s.isCurrent ? 'var(--color-success)' : 'var(--color-primary)', marginTop: '2px' }}>
                            {info.isMobile ? <Smartphone size={18} /> : <Monitor size={18} />}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 700, fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                              <span>{info.label}</span>
                              {s.isCurrent && <span className="badge badge-success" style={{ fontSize: '0.68rem', padding: '0.12rem 0.45rem' }}>Este dispositivo</span>}
                            </div>
                            <div style={{ fontSize: '0.74rem', color: 'var(--color-text-light)', marginTop: '0.15rem' }}>
                              IP: <span style={{ fontFamily: 'monospace' }}>{s.ip_address || '—'}</span> · Inicio: {s.login_time || '—'}
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>
                              Última actividad: {s.last_activity || '—'}
                            </div>
                          </div>
                        </div>

                        {!s.isCurrent && (
                          <button
                            type="button"
                            className="btn btn-outline"
                            disabled={revokingId === s.id}
                            onClick={() => handleRevokeSession(s.id)}
                            style={{ fontSize: '0.75rem', padding: '0.3rem 0.65rem', color: 'var(--color-danger)', borderColor: 'rgba(239, 68, 68, 0.35)' }}
                          >
                            <Trash2 size={13} /> Desconectar
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

export default MyProfileModal;
