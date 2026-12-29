import React, { useState, useEffect, useCallback } from 'react';
import { useInventory } from '../../context/InventoryContext';
import { Plus, Trash2, Home, Save, Image as ImageIcon, GitBranch, Calendar, Palette, Mail, CheckCircle2, AlertCircle } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { formatDate } from '../../utils/formatUtils';
import { WINDOWS_THEMES } from '../../config/themes';
import BackupRestore from './BackupRestore';
import EmailConfigModal from '../Email/EmailConfigModal';
import EmailSettingsPanel from '../Email/EmailSettingsPanel';
import { confirmAction } from '../Common/ConfirmDialog';
import { emailApiFetch, safeReadJson } from '../../utils/emailSettingsUtils';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const Settings = () => {
  const {
    categories,
    documentTypes,
    settings,
    categoryUnits,
    versions,
    addCategory,
    deleteCategory,
    addDocumentType,
    deleteDocumentType,
    updateSettings,
    updateCategoryUnit,
    addVersion,
    deleteVersion,
    theme,
    setTheme,
    isAdmin,
    canCreate,
    canEdit,
    canDelete
  } = useInventory();
  const allowEdit = canEdit('settings');
  const allowCreateVersion = canCreate('security-changelog');
  const allowDeleteVersion = canDelete('security-changelog');
  const allowEmailConfig = isAdmin || canCreate('email') || canEdit('email');
  const isSystemAdmin = isAdmin;
  const [newCat, setNewCat] = useState('');
  const [newDocType, setNewDocType] = useState('');
  const [systemName, setSystemName] = useState(settings?.name || '');
  const [systemLogo, setSystemLogo] = useState(settings?.logo || null);
  const [versionDescription, setVersionDescription] = useState('');
  const [emailConfig, setEmailConfig] = useState(null);
  const [emailConfigForbidden, setEmailConfigForbidden] = useState(false);
  const [emailModalOpen, setEmailModalOpen] = useState(false);
  const [emailPanelExpanded, setEmailPanelExpanded] = useState(false);

  const loadEmailConfig = useCallback(async () => {
    try {
      const res = await emailApiFetch(`${API_BASE_URL}/api/email/config`);
      if (res.status === 403) {
        setEmailConfigForbidden(true);
        return;
      }
      if (!res.ok) return;
      const data = await safeReadJson(res);
      if (data._nonJson) return;
      setEmailConfigForbidden(false);
      setEmailConfig(data);
    } catch {
      // Silencioso en modo offline o si el servicio no está disponible
    }
  }, []);

  useEffect(() => {
    if (!allowEmailConfig) return;
    loadEmailConfig();
  }, [allowEmailConfig, loadEmailConfig]);

  useEffect(() => {
    setSystemName(settings?.name || '');
    setSystemLogo(settings?.logo || null);
  }, [settings?.name, settings?.logo]);

  const handleAddCat = async (e) => {
    e.preventDefault();
    if (!allowEdit) return;
    if (newCat.trim()) {
      try {
        const res = await addCategory(newCat.trim());
        if (res === undefined || res?.success) {
          setNewCat('');
          toast.success('Categoría agregada');
        } else {
          toast.error(res?.message || 'Error al agregar categoría');
        }
      } catch {
        toast.error('Error al agregar categoría');
      }
    }
  };

  const handleDeleteCategory = async (categoryName) => {
    if (!allowEdit) return;
    const confirmed = await confirmAction({
      title: 'Eliminar categoría',
      message: `¿Seguro que deseas eliminar la categoría "${categoryName}"?`,
      confirmLabel: 'Eliminar',
      variant: 'danger'
    });
    if (!confirmed) return;
    try {
      const res = await deleteCategory(categoryName);
      if (res === undefined || res?.success) {
        toast.success('Categoría eliminada');
      } else {
        toast.error(res?.message || 'Error al eliminar categoría');
      }
    } catch {
      toast.error('Error al eliminar categoría');
    }
  };

  const handleAddDocType = async (e) => {
    e.preventDefault();
    if (!allowEdit) return;
    if (newDocType.trim()) {
      try {
        const res = await addDocumentType(newDocType.trim());
        if (res === undefined || res?.success) {
          setNewDocType('');
          toast.success('Tipo de documento agregado');
        } else {
          toast.error(res?.message || 'Error al agregar tipo de documento');
        }
      } catch {
        toast.error('Error al agregar tipo de documento');
      }
    }
  };

  const handleDeleteDocType = async (docTypeName) => {
    if (!allowEdit) return;
    const confirmed = await confirmAction({
      title: 'Eliminar tipo de documento',
      message: `¿Seguro que deseas eliminar el tipo de documento "${docTypeName}"?`,
      confirmLabel: 'Eliminar',
      variant: 'danger'
    });
    if (!confirmed) return;
    try {
      const res = await deleteDocumentType(docTypeName);
      if (res === undefined || res?.success) {
        toast.success('Tipo de documento eliminado');
      } else {
        toast.error(res?.message || 'Error al eliminar tipo de documento');
      }
    } catch {
      toast.error('Error al eliminar tipo de documento');
    }
  };

  const handleLogoChange = (e) => {
    if (!allowEdit) return;
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onloadend = () => {
        setSystemLogo(reader.result);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!allowEdit) return;
    try {
      const res = await updateSettings({ name: systemName, logo: systemLogo });
      if (res === undefined || res?.success) {
        toast.success('Configuración del sistema guardada');
      } else {
        toast.error(res?.message || 'Error al guardar la configuración');
      }
    } catch {
      toast.error('Error al guardar la configuración');
    }
  };

  const handleAddVersion = async (e) => {
    e.preventDefault();
    if (!allowCreateVersion || !versionDescription.trim()) return;
    const result = await addVersion(versionDescription.trim());
    if (result?.success) {
      setVersionDescription('');
      toast.success('Versión registrada');
    } else {
      toast.error(result?.message || 'Error al registrar la versión');
    }
  };

  const handleDeleteVersion = async (id) => {
    if (!allowDeleteVersion) return;
    const confirmed = await confirmAction({
      title: 'Eliminar versión',
      message: '¿Seguro que deseas eliminar esta versión del log?',
      confirmLabel: 'Eliminar',
      variant: 'danger'
    });
    if (!confirmed) return;
    try {
      const res = await deleteVersion(id);
      if (res === undefined || res?.success) {
        toast.success('Versión eliminada');
      } else {
        toast.error(res?.message || 'Error al eliminar la versión');
      }
    } catch {
      toast.error('Error al eliminar la versión');
    }
  };

  const handleUpdateCategoryUnit = async (categoryName, nextUnit) => {
    if (!allowEdit) return;
    const res = await updateCategoryUnit(categoryName, nextUnit);
    if (res?.success) {
      toast.success(res.message || 'Unidad de categoría actualizada');
    } else if (res && !res.success) {
      toast.error(res.message || 'No se pudo actualizar la unidad de categoría');
    }
  };

  return (
    <div>
      <div className="topbar">
        <h1 className="page-title">Configuración del Sistema</h1>
      </div>

      <div className="grid grid-cols-1" style={{ marginBottom: '2rem' }}>
        <div className="card">
          <h2 style={{ fontSize: '1.2rem', marginBottom: '1.5rem', color: 'var(--color-primary)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Home size={20} /> Personalización del Sistema
          </h2>
          <form onSubmit={handleSaveSettings} className="grid grid-cols-2" style={{ alignItems: 'flex-start' }}>
            <div className="form-group">
              <label className="form-label">Nombre del Sistema</label>
              <input 
                type="text" 
                className="form-input" 
                value={systemName} 
                onChange={(e) => setSystemName(e.target.value)} 
                placeholder="Nombre de tu empresa/sistema" 
                disabled={!allowEdit}
                required 
              />
              <p style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', marginTop: '0.5rem' }}>
                Este nombre aparecerá en el menú lateral y en la pantalla de inicio.
              </p>
            </div>

            <div className="form-group">
              <label className="form-label">Logotipo</label>
              <div style={{ display: 'flex', gap: '1.25rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ 
                  width: '80px', 
                  height: '80px', 
                  flexShrink: 0,
                  border: '2px dashed var(--color-border)', 
                  borderRadius: 'var(--radius)', 
                  display: 'flex', 
                  alignItems: 'center', 
                  justifyContent: 'center',
                  backgroundColor: 'var(--color-bg)',
                  overflow: 'hidden'
                }}>
                  {systemLogo ? (
                    <img src={systemLogo} alt="Logo Preview" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
                  ) : (
                    <ImageIcon size={32} style={{ color: 'var(--color-text-light)' }} />
                  )}
                </div>
                <div style={{ flex: '1 1 180px', minWidth: 0 }}>
                  <input 
                    type="file" 
                    accept="image/*" 
                    disabled={!allowEdit}
                    onChange={handleLogoChange}
                    style={{ fontSize: '0.875rem', color: 'var(--color-text-light)', maxWidth: '100%' }}
                  />
                  {allowEdit && systemLogo && (
                    <button 
                      type="button" 
                      onClick={() => setSystemLogo(null)} 
                      style={{ 
                        background: 'none', 
                        border: 'none', 
                        color: 'var(--color-danger)', 
                        fontSize: '0.75rem', 
                        cursor: 'pointer',
                        marginTop: '0.5rem',
                        display: 'block'
                      }}
                    >
                      Quitar Logo
                    </button>
                  )}
                </div>
              </div>
            </div>

            {allowEdit && (
              <div style={{ gridColumn: '1 / -1', textAlign: 'right', marginTop: '1rem' }}>
                <button type="submit" className="btn btn-primary">
                  <Save size={18} /> Guardar Cambios del Sistema
                </button>
              </div>
            )}
          </form>
        </div>

        {/* Theme Customizer Card (Windows 11 Gallery) */}
        <div className="card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.5rem' }}>
            <h2 style={{ fontSize: '1.2rem', color: 'var(--color-primary)', display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
              <Palette size={20} /> Temas de Windows 11
            </h2>
            <span style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem', borderRadius: 'var(--radius-full)', backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', color: 'var(--color-text-light)' }}>
              Fluent / Mica Design
            </span>
          </div>
          <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem', marginBottom: '1.25rem' }}>
            Selecciona un tema para aplicar a la plataforma. Cada estilo calibra los fondos, tarjetas, contraste y acentos cromáticos.
          </p>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))', gap: '1rem' }}>
            {WINDOWS_THEMES.map(t => {
              const isSelected = (theme === t.id) || (theme === 'navy' && t.id === 'dark') || (theme === 'emerald' && t.id === 'sunrise');
              return (
                <div
                  key={t.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  onClick={() => setTheme(t.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setTheme(t.id);
                    }
                  }}
                  style={{
                    border: isSelected ? '2px solid var(--color-primary)' : '1px solid var(--color-border)',
                    borderRadius: 'var(--radius-lg)',
                    padding: '0.65rem',
                    cursor: 'pointer',
                    backgroundColor: 'var(--color-surface)',
                    boxShadow: isSelected ? '0 0 0 3px rgba(0, 103, 192, 0.2), var(--shadow)' : 'var(--shadow-sm)',
                    transition: 'var(--transition)',
                    position: 'relative',
                    overflow: 'hidden'
                  }}
                  title={`Aplicar tema ${t.name}`}
                >
                  {/* Wallpaper / Visual Thumbnail inspired by Windows 11 */}
                  <div
                    style={{
                      height: '95px',
                      borderRadius: 'calc(var(--radius) - 2px)',
                      background: t.thumbGradient,
                      position: 'relative',
                      overflow: 'hidden',
                      marginBottom: '0.65rem',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      border: '1px solid rgba(255, 255, 255, 0.15)'
                    }}
                  >
                    {/* Stylized Glow Orb */}
                    <div
                      style={{
                        position: 'absolute',
                        width: '65px',
                        height: '65px',
                        borderRadius: '50%',
                        background: t.color,
                        opacity: 0.85,
                        filter: 'blur(12px)',
                        top: '15%',
                        left: '20%'
                      }}
                    />
                    
                    {/* Mini Windows 11 Surface Preview Capsule (Bottom-Right) */}
                    <div
                      style={{
                        position: 'absolute',
                        bottom: '8px',
                        right: '8px',
                        width: '42px',
                        height: '42px',
                        borderRadius: '8px',
                        backgroundColor: t.pillBg,
                        border: '1px solid rgba(255, 255, 255, 0.2)',
                        boxShadow: '0 4px 10px rgba(0, 0, 0, 0.35)',
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'flex-end',
                        alignItems: 'center',
                        padding: '5px'
                      }}
                    >
                      {/* Mini Accent Pill */}
                      <div
                        style={{
                          width: '24px',
                          height: '7px',
                          borderRadius: '4px',
                          backgroundColor: t.pillAccent,
                          boxShadow: `0 0 4px ${t.pillAccent}`
                        }}
                      />
                    </div>
                  </div>

                  {/* Theme Info */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.2rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <span style={{ width: '10px', height: '10px', borderRadius: '50%', backgroundColor: t.color, display: 'inline-block' }} />
                      <strong style={{ fontSize: '0.85rem', color: 'var(--color-text)' }}>{t.name}</strong>
                    </div>
                    {isSelected && (
                      <span style={{ fontSize: '0.65rem', padding: '1px 6px', borderRadius: '10px', backgroundColor: 'var(--color-primary)', color: 'var(--color-on-primary, #ffffff)', fontWeight: 'bold' }}>
                        Activo
                      </span>
                    )}
                  </div>
                  <p style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', margin: 0, lineHeight: 1.3 }}>
                    {t.subtitle}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2">
        {/* Categories */}
        <div className="card">
          <h2 style={{ fontSize: '1.2rem', marginBottom: '1rem', color: 'var(--color-primary)' }}>Categorías</h2>
          {allowEdit && (
            <form onSubmit={handleAddCat} style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
              <input type="text" className="form-input" style={{ flex: '1 1 160px', minWidth: 0 }} value={newCat} onChange={(e) => setNewCat(e.target.value)} placeholder="Nueva categoría" required />
              <button type="submit" className="btn btn-primary" aria-label="Agregar categoría"><Plus size={18} /></button>
            </form>
          )}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {categories.map((c) => (
              <li key={c} style={{ padding: '0.75rem 0', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                <span style={{ flex: '1 1 120px', minWidth: 0 }}>{c}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <label style={{ fontSize: '0.75rem', color: 'var(--color-text-light)' }}>Métrica:</label>
                  <select 
                    className="form-select" 
                    style={{ padding: '0.25rem 0.5rem', fontSize: '0.875rem', width: 'auto' }}
                    value={categoryUnits[c] || 'units'}
                    disabled={!allowEdit}
                    onChange={(e) => handleUpdateCategoryUnit(c, e.target.value)}
                  >
                    <option value="units">Unidades</option>
                    <option value="pounds">Libras</option>
                    <option value="baskets">Cestas</option>
                  </select>
                  {allowEdit && (
                    <button type="button" onClick={() => handleDeleteCategory(c)} className="btn btn-danger" style={{ padding: '0.25rem' }} aria-label={`Eliminar categoría ${c}`} title="Eliminar categoría"><Trash2 size={14} /></button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>

        {/* Document Types */}
        <div className="card">
          <h2 style={{ fontSize: '1.2rem', marginBottom: '1rem', color: 'var(--color-primary)' }}>Tipos de Documento</h2>
          {allowEdit && (
            <form onSubmit={handleAddDocType} style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
              <input type="text" className="form-input" style={{ flex: '1 1 160px', minWidth: 0 }} value={newDocType} onChange={(e) => setNewDocType(e.target.value)} placeholder="Nuevo tipo" required />
              <button type="submit" className="btn btn-primary" aria-label="Agregar tipo de documento"><Plus size={18} /></button>
            </form>
          )}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {documentTypes.map((d) => (
              <li key={d} style={{ padding: '0.5rem 0', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <span style={{ minWidth: 0 }}>{d}</span>
                {allowEdit && (
                  <button type="button" onClick={() => handleDeleteDocType(d)} className="btn btn-danger" style={{ padding: '0.25rem' }} aria-label={`Eliminar tipo de documento ${d}`} title="Eliminar tipo de documento"><Trash2 size={14} /></button>
                )}
              </li>
            ))}
          </ul>
        </div>

      </div>

      <div className="grid grid-cols-1" style={{ marginBottom: '2rem', marginTop: '1.5rem' }}>
        <div className="card">
          <h2 style={{ fontSize: '1.2rem', marginBottom: '0.5rem', color: 'var(--color-primary)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <GitBranch size={20} /> Log de Versiones
          </h2>
          <p style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', marginBottom: '1.5rem' }}>
            Registra cada versión del sistema. La numeración (V1, V2...) se asigna automáticamente y de forma única, y la versión más reciente se muestra en el menú lateral y en la pantalla de inicio.
          </p>

          {allowCreateVersion && (
            <form onSubmit={handleAddVersion} style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.5rem', alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div className="form-group" style={{ flex: '1 1 220px', minWidth: 0, marginBottom: 0 }}>
                <label className="form-label">Descripción de la versión</label>
                <input
                  type="text"
                  className="form-input"
                  value={versionDescription}
                  onChange={(e) => setVersionDescription(e.target.value)}
                  placeholder="Ej. Corrección de bugs en captura de movimientos..."
                  required
                />
              </div>
              <button type="submit" className="btn btn-primary" style={{ whiteSpace: 'nowrap' }}>
                <Plus size={18} /> Registrar Versión
              </button>
            </form>
          )}

          {versions.length === 0 ? (
            <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem', fontStyle: 'italic' }}>No se han registrado versiones todavía.</p>
          ) : (
            <div className="table-container" style={{ border: 'none', boxShadow: 'none' }}>
              <table>
                <thead>
                  <tr>
                    <th style={{ width: '120px' }}>Versión</th>
                    <th style={{ width: '140px' }}>Fecha</th>
                    <th>Descripción</th>
                    <th style={{ width: '60px' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {versions.map(v => (
                    <tr key={v.id}>
                      <td>
                        <span className="badge badge-primary" style={{ fontWeight: 'bold' }}>{v.version}</span>
                      </td>
                      <td style={{ color: 'var(--color-text-light)', fontSize: '0.875rem' }}>
                        <Calendar size={12} style={{ verticalAlign: 'middle', marginRight: '0.25rem' }} />
                        {formatDate(v.date)} {v.time ? `· ${v.time}` : ''}
                      </td>
                      <td style={{ fontWeight: '400' }}>{v.description}</td>
                      <td>
                        {allowDeleteVersion && !v.isOfficial && !v.isGitCommit && (
                          <button type="button" onClick={() => handleDeleteVersion(v.id)} className="btn btn-danger" style={{ padding: '0.25rem' }} title="Eliminar versión" aria-label={`Eliminar versión ${v.version}`}>
                            <Trash2 size={14} />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Correo Corporativo (IMAP / SMTP) */}
      {allowEmailConfig && !emailConfigForbidden && (
        <div className="grid grid-cols-1" style={{ marginBottom: '2rem', marginTop: '1.5rem' }}>
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '1.15rem 1.25rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '1rem' }}>
              <div style={{ minWidth: 0, flex: '1 1 260px' }}>
                <h2 style={{ fontSize: '1.2rem', marginBottom: '0.35rem', color: 'var(--color-primary)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <Mail size={20} /> Correo Corporativo (IMAP / SMTP)
                </h2>
                <p style={{ fontSize: '0.85rem', color: 'var(--color-text-light)', margin: 0 }}>
                  {emailConfig?.isConfigured ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <CheckCircle2 size={15} style={{ color: 'var(--color-success)', flexShrink: 0 }} />
                      <span>Configurado: <strong style={{ color: 'var(--color-text)' }}>{emailConfig.email}</strong></span>
                      <span style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                        (IMAP {emailConfig.imap_host}:{emailConfig.imap_port} · SMTP {emailConfig.smtp_host}:{emailConfig.smtp_port}
                        {emailConfig.templates ? ` · ${Object.keys(emailConfig.templates).length} plantilla(s)` : ''}
                        {Array.isArray(emailConfig.contacts) ? ` · ${emailConfig.contacts.length} contacto(s)` : ''})
                      </span>
                    </span>
                  ) : (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                      <AlertCircle size={15} style={{ color: 'var(--color-warning)', flexShrink: 0 }} />
                      <span>Sin configurar. Configura servidores, firma enriquecida, plantillas, contactos y políticas globales.</span>
                    </span>
                  )}
                </p>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setEmailModalOpen(true)}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  <Mail size={16} /> Abrir en Modal
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setEmailPanelExpanded((prev) => !prev)}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  <Mail size={16} /> {emailPanelExpanded ? 'Ocultar Configuración' : 'Expandir Configuración Completa'}
                </button>
              </div>
            </div>
            {emailPanelExpanded && (
              <div style={{ borderTop: '1px solid var(--color-border)' }}>
                <EmailSettingsPanel
                  embedded
                  onSaved={(cfg) => {
                    setEmailConfig((prev) => ({ ...(prev || {}), ...cfg }));
                    setEmailConfigForbidden(false);
                    loadEmailConfig();
                  }}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Backup and Restore System (solo administradores) */}
      {isSystemAdmin && <BackupRestore />}

      {allowEmailConfig && (
        <EmailConfigModal
          isOpen={emailModalOpen}
          onClose={() => setEmailModalOpen(false)}
          onSaved={(cfg) => {
            setEmailConfig(cfg);
            setEmailConfigForbidden(false);
            loadEmailConfig();
          }}
        />
      )}
    </div>
  );
};

export default Settings;
