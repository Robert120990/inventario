import React, { useState, useEffect } from 'react';
import { useInventory } from '../../../context/InventoryContext';
import { Bell, BellRing, BellOff, CheckCheck, AlertTriangle, Info, CheckCircle2, AlertOctagon, Plus, X, Calendar } from 'lucide-react';
import { toast } from 'react-hot-toast';
import {
  getDesktopNotificationsEnabled,
  getNotificationPermission,
  requestPushNotificationPermission,
  setDesktopNotificationsEnabled,
  showSystemPushNotification,
  notifyEmailConfigUpdated
} from '../../../utils/emailPushNotifications';

const NOTIF_ICONS = {
  info: <Info size={20} style={{ color: 'var(--color-primary)' }} />,
  warning: <AlertTriangle size={20} style={{ color: '#f59e0b' }} />,
  success: <CheckCircle2 size={20} style={{ color: 'var(--color-success)' }} />,
  danger: <AlertOctagon size={20} style={{ color: 'var(--color-danger)' }} />
};

const NotificationCenter = () => {
  const { notifications, fetchNotifications, markNotificationAsRead, markAllNotificationsAsRead, addNotification, canCreate } = useInventory();
  const [filter, setFilter] = useState('all'); // 'all' or 'unread'
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [type, setType] = useState('info');
  const [saving, setSaving] = useState(false);
  const [pushPerm, setPushPerm] = useState(() => getNotificationPermission());
  const [desktopEnabled, setDesktopEnabled] = useState(() => getDesktopNotificationsEnabled());

  useEffect(() => {
    fetchNotifications();
  }, []);

  useEffect(() => {
    const syncPerm = () => {
      setPushPerm(getNotificationPermission());
      setDesktopEnabled(getDesktopNotificationsEnabled());
    };
    window.addEventListener('email:push-permission-changed', syncPerm);
    window.addEventListener('focus', syncPerm);
    return () => {
      window.removeEventListener('email:push-permission-changed', syncPerm);
      window.removeEventListener('focus', syncPerm);
    };
  }, []);

  useEffect(() => {
    if (!isModalOpen) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !saving) {
        setIsModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isModalOpen, saving]);

  const filtered = notifications.filter(n => {
    if (filter === 'unread') return !n.isRead;
    return true;
  });

  const handleMarkAll = async () => {
    await markAllNotificationsAsRead();
    toast.success('Todas las notificaciones marcadas como leídas');
  };

  const handleCreateNotification = async (e) => {
    e.preventDefault();
    if (!title.trim() || !message.trim()) {
      toast.error('Título y mensaje son obligatorios');
      return;
    }
    setSaving(true);
    try {
      const res = await addNotification({ title, message, type });
      if (res.success) {
        toast.success('Notificación enviada al sistema');
        setIsModalOpen(false);
        setTitle('');
        setMessage('');
      } else {
        toast.error(res.message || 'Error al enviar la notificación');
      }
    } catch (err) {
      toast.error('Error al conectar');
    } finally {
      setSaving(false);
    }
  };

  const allowCreate = canCreate('security-notifications');

  return (
    <div>
      <div className="topbar">
        <div>
          <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Bell size={24} style={{ color: 'var(--color-primary)' }} /> Bandeja de Notificaciones
          </h1>
          <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem' }}>
            Avisos del sistema, alertas automáticas de inventario y comunicados de administración.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {pushPerm !== 'unsupported' && (
            <button
              type="button"
              className={`btn ${pushPerm === 'granted' ? 'btn-outline' : 'btn-primary'}`}
              onClick={async () => {
                if (pushPerm === 'denied') {
                  toast.error('Notificaciones bloqueadas por el navegador. Habilítalas desde el icono de candado de la URL.');
                  return;
                }
                if (pushPerm === 'granted') {
                  const res = await showSystemPushNotification({
                    title: 'Notificaciones de Escritorio activas',
                    body: 'Recibirás alertas en tu escritorio al llegar nuevos correos o cuando un correo no se pueda enviar.',
                    tag: `inv-notif-test-${Date.now()}`,
                    data: { view: 'email', tab: 'inbox' },
                    playSound: true
                  });
                  if (res.shown) {
                    toast.success('Notificación enviada al escritorio. Si no ves el globo, verifica "No molestar" en Windows.');
                  }
                  return;
                }
                const res = await requestPushNotificationPermission();
                setPushPerm(res.permission);
                if (res.permission === 'granted') {
                  toast.success('Notificaciones de Escritorio activadas para correo recibido y correo no enviado.');
                  notifyEmailConfigUpdated();
                  showSystemPushNotification({
                    title: 'Notificaciones de Escritorio activadas',
                    body: 'Ahora recibirás alertas en tu escritorio de correo recibido y correos no enviados.',
                    tag: 'inv-notif-welcome',
                    data: { view: 'email', tab: 'inbox' },
                    playSound: true
                  });
                } else if (res.permission === 'denied') {
                  toast.error('Permiso denegado por el navegador.');
                }
              }}
              style={pushPerm === 'granted' && desktopEnabled ? { color: 'var(--color-success)', borderColor: 'var(--color-success)' } : undefined}
              title={pushPerm === 'granted' ? 'Clic para enviar una notificación de prueba al escritorio' : 'Activar notificaciones de escritorio del navegador'}
            >
              {pushPerm === 'granted' && desktopEnabled ? <BellRing size={16} /> : (pushPerm === 'denied' || (pushPerm === 'granted' && !desktopEnabled) ? <BellOff size={16} /> : <Bell size={16} />)}
              {pushPerm === 'granted' ? (desktopEnabled ? 'Escritorio Activo' : 'Escritorio Pausado') : (pushPerm === 'denied' ? 'Push Bloqueado' : 'Activar en Escritorio')}
            </button>
          )}
          {pushPerm === 'granted' && (
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => {
                const next = setDesktopNotificationsEnabled(!desktopEnabled);
                setDesktopEnabled(next);
                toast.success(next ? 'Notificaciones de escritorio reanudadas.' : 'Notificaciones de escritorio pausadas.');
              }}
              title={desktopEnabled ? 'Pausar avisos nativos de escritorio temporalmente' : 'Reanudar avisos nativos de escritorio'}
            >
              {desktopEnabled ? <BellOff size={15} /> : <BellRing size={15} />}
              {desktopEnabled ? 'Pausar Escritorio' : 'Reanudar Escritorio'}
            </button>
          )}
          <button type="button" className="btn btn-outline" onClick={handleMarkAll}>
            <CheckCheck size={16} /> Marcar Todas Leídas
          </button>
          {allowCreate && (
            <button type="button" className="btn btn-primary" onClick={() => setIsModalOpen(true)}>
              <Plus size={16} /> Nueva Notificación
            </button>
          )}
        </div>
      </div>


      <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
        <button
          type="button"
          className={`btn ${filter === 'all' ? 'btn-primary' : 'btn-outline'}`}
          onClick={() => setFilter('all')}
          style={{ fontSize: '0.85rem' }}
        >
          Todas ({notifications.length})
        </button>
        <button
          type="button"
          className={`btn ${filter === 'unread' ? 'btn-primary' : 'btn-outline'}`}
          onClick={() => setFilter('unread')}
          style={{ fontSize: '0.85rem' }}
        >
          No leídas ({notifications.filter(n => !n.isRead).length})
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', maxWidth: '850px' }}>
        {filtered.map(notif => (
          <div
            key={notif.id}
            className="card"
            style={{
              display: 'flex',
              gap: '1rem',
              alignItems: 'flex-start',
              padding: '1.25rem',
              backgroundColor: notif.isRead ? 'var(--color-surface)' : 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.12)',
              borderLeft: notif.isRead ? '1px solid var(--color-border)' : '4px solid var(--color-primary)'
            }}
          >
            <div style={{ padding: '0.5rem', borderRadius: '50%', backgroundColor: 'var(--color-bg)', flexShrink: 0 }}>
              {NOTIF_ICONS[notif.type] || NOTIF_ICONS.info}
            </div>

            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.4rem', marginBottom: '0.25rem' }}>
                <h3 style={{ fontSize: '1rem', fontWeight: '600', margin: 0, color: 'var(--color-text)' }}>
                  {notif.title}
                </h3>
                <span style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                  <Calendar size={12} /> {notif.date}
                </span>
              </div>
              <p style={{ fontSize: '0.875rem', color: 'var(--color-text-light)', margin: '0.25rem 0 0.75rem 0', lineHeight: 1.5 }}>
                {notif.message}
              </p>

              {!notif.isRead && (
                <button
                  type="button"
                  onClick={() => markNotificationAsRead(notif.id)}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--color-primary)',
                    fontSize: '0.75rem',
                    fontWeight: '600',
                    cursor: 'pointer',
                    padding: 0
                  }}
                >
                  Marcar como leída
                </button>
              )}
            </div>
          </div>
        ))}

        {filtered.length === 0 && (
          <div className="card" style={{ textAlign: 'center', padding: '3rem' }}>
            <Bell size={40} style={{ color: 'var(--color-text-light)', margin: '0 auto 1rem', opacity: 0.4 }} />
            <h3 style={{ color: 'var(--color-text)', margin: 0 }}>No hay notificaciones</h3>
            <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem', marginTop: '0.5rem' }}>
              {filter === 'unread' ? 'Estás al día con todas tus notificaciones.' : 'No se han registrado notificaciones todavía.'}
            </p>
          </div>
        )}
      </div>

      {isModalOpen && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setIsModalOpen(false);
          }}
        >
          <div
            className="modal-content"
            role="dialog"
            aria-modal="true"
            aria-labelledby="notification-modal-title"
            style={{ maxWidth: '500px', width: '95%' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', marginBottom: '1.25rem' }}>
              <h2 id="notification-modal-title" style={{ fontSize: '1.15rem', margin: 0, color: 'var(--color-primary)' }}>Crear Notificación del Sistema</h2>
              <button type="button" className="btn btn-outline" onClick={() => setIsModalOpen(false)} aria-label="Cerrar modal de notificación" style={{ padding: '0.35rem', minWidth: '36px', minHeight: '36px', flexShrink: 0 }}>
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleCreateNotification}>
              <div className="form-group" style={{ marginBottom: '1rem' }}>
                <label className="form-label">Tipo de Notificación</label>
                <select className="form-select" value={type} onChange={(e) => setType(e.target.value)}>
                  <option value="info">Información General</option>
                  <option value="warning">Advertencia / Alerta</option>
                  <option value="success">Éxito / Confirmación</option>
                  <option value="danger">Urgente / Seguridad</option>
                </select>
              </div>

              <div className="form-group" style={{ marginBottom: '1rem' }}>
                <label className="form-label">Título</label>
                <input
                  type="text"
                  className="form-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Ej: Mantenimiento programado de almacén"
                  required
                />
              </div>

              <div className="form-group" style={{ marginBottom: '1.5rem' }}>
                <label className="form-label">Mensaje o Contenido</label>
                <textarea
                  className="form-input"
                  rows={4}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder="Escribe el detalle del aviso para los usuarios..."
                  required
                ></textarea>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '1rem' }}>
                <button type="button" className="btn btn-outline" onClick={() => setIsModalOpen(false)} disabled={saving}>
                  Cancelar
                </button>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? 'Enviando...' : 'Enviar Notificación'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default NotificationCenter;
