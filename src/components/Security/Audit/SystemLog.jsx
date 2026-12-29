import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useInventory } from '../../../context/InventoryContext';
import { FileText, Search, RefreshCw, Download, User, Calendar, FileSpreadsheet, ChevronLeft, ChevronRight } from 'lucide-react';
import { exportBitacora } from '../../../utils/exportManager';
import { toast } from 'react-hot-toast';

const ACTION_COLORS = {
  LOGIN: 'badge-success',
  LOGOUT: 'badge-gray',
  LOGIN_FAILED: 'badge-danger',
  CHANGE_OWN_PASSWORD: 'badge-warning',
  REVOKE_SESSION: 'badge-danger',
  CREATE_USER: 'badge-primary',
  UPDATE_USER: 'badge-warning',
  DELETE_USER: 'badge-danger',
  UPDATE_PERMISSIONS: 'badge-primary',
  CREATE_ROLE: 'badge-primary',
  UPDATE_ROLE: 'badge-warning',
  DELETE_ROLE: 'badge-danger',
  CREATE_PRODUCT: 'badge-primary',
  UPDATE_PRODUCT: 'badge-warning',
  DELETE_PRODUCT: 'badge-danger',
  BULK_SYNC_PRODUCTS: 'badge-primary',
  INVENTORY_ADJUSTMENT: 'badge-danger',
  MOVEMENT_IN: 'badge-success',
  MOVEMENT_OUT: 'badge-danger',
  UPDATE_MOVEMENT: 'badge-warning',
  DELETE_MOVEMENT: 'badge-danger',
  FREEZE_DAILY_CUT: 'badge-primary',
  UPDATE_DAILY_CUT: 'badge-warning',
  DELETE_DAILY_CUT: 'badge-danger',
  FREEZE_INSURANCE_CUT: 'badge-primary',
  UPDATE_INSURANCE_CUT: 'badge-warning',
  DELETE_INSURANCE_CUT: 'badge-danger',
  EMIT_SIPE_DTE: 'badge-success',
  SEND_EMAIL: 'badge-primary',
  CONFIGURE_EMAIL: 'badge-warning',
  DELETE_EMAIL_CONFIG: 'badge-danger',
  CREATE_VERSION: 'badge-primary',
  DELETE_VERSION: 'badge-danger',
  UPDATE_SETTINGS: 'badge-primary',
  UPDATE_CONTRACT_RATES: 'badge-warning',
  EXPORT_BACKUP: 'badge-primary',
  RESTORE_BACKUP: 'badge-danger'
};

const ACTION_LABELS = {
  LOGIN: 'Inicios de Sesión',
  LOGOUT: 'Cierres de Sesión',
  LOGIN_FAILED: 'Fallos de Acceso',
  CHANGE_OWN_PASSWORD: 'Cambio de Contraseña',
  REVOKE_SESSION: 'Cierre de Sesión Remota',
  CREATE_USER: 'Creación Usuarios',
  UPDATE_USER: 'Edición Usuarios',
  DELETE_USER: 'Eliminación Usuarios',
  UPDATE_PERMISSIONS: 'Cambio de Permisos',
  CREATE_ROLE: 'Creación Roles',
  UPDATE_ROLE: 'Edición Roles',
  DELETE_ROLE: 'Eliminación Roles',
  CREATE_PRODUCT: 'Creación Productos',
  UPDATE_PRODUCT: 'Edición Productos',
  DELETE_PRODUCT: 'Eliminación Productos',
  BULK_SYNC_PRODUCTS: 'Sincronización Masiva Productos',
  INVENTORY_ADJUSTMENT: 'Ajustes de Inventario',
  MOVEMENT_IN: 'Movimientos de Entrada',
  MOVEMENT_OUT: 'Movimientos de Salida',
  UPDATE_MOVEMENT: 'Edición Movimientos',
  DELETE_MOVEMENT: 'Eliminación Movimientos',
  FREEZE_DAILY_CUT: 'Congelar Corte Diario',
  UPDATE_DAILY_CUT: 'Edición Corte Diario',
  DELETE_DAILY_CUT: 'Eliminación Corte Diario',
  FREEZE_INSURANCE_CUT: 'Congelar Corte de Seguro',
  UPDATE_INSURANCE_CUT: 'Edición Corte de Seguro',
  DELETE_INSURANCE_CUT: 'Eliminación Corte de Seguro',
  EMIT_SIPE_DTE: 'Emisión DTE SIPE',
  SEND_EMAIL: 'Envío de Correo',
  CONFIGURE_EMAIL: 'Configuración de Correo',
  DELETE_EMAIL_CONFIG: 'Eliminación Config. Correo',
  CREATE_VERSION: 'Registro de Versiones',
  DELETE_VERSION: 'Eliminación de Versiones',
  UPDATE_SETTINGS: 'Actualización Configuración',
  UPDATE_CONTRACT_RATES: 'Actualización Tarifas Contrato',
  EXPORT_BACKUP: 'Exportación de Respaldo',
  RESTORE_BACKUP: 'Restauración de Respaldo'
};

const SystemLog = () => {
  const { systemLogs, fetchSystemLogs, canExport } = useInventory();
  const allowExport = canExport('security-logs');
  const [search, setSearch] = useState('');
  const [selectedModule, setSelectedModule] = useState('all');
  const [selectedAction, setSelectedAction] = useState('all');
  const [loading, setLoading] = useState(false);
  const [pageSize, setPageSize] = useState(25);
  const [currentPage, setCurrentPage] = useState(1);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      await fetchSystemLogs({
        module: selectedModule,
        action: selectedAction,
        search,
        limit: 300
      });
      setCurrentPage(1);
    } catch {
      toast.error('Error al cargar bitácora');
    } finally {
      setLoading(false);
    }
  }, [fetchSystemLogs, selectedModule, selectedAction, search]);

  useEffect(() => {
    loadLogs();
  }, [selectedModule, selectedAction]);

  const isAllPages = pageSize === 'all';
  const totalPages = isAllPages ? 1 : Math.max(1, Math.ceil(systemLogs.length / Number(pageSize || 25)));
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const paginatedLogs = useMemo(() => {
    if (isAllPages) return systemLogs;
    const size = Number(pageSize || 25);
    const start = (safePage - 1) * size;
    return systemLogs.slice(start, start + size);
  }, [systemLogs, isAllPages, pageSize, safePage]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    loadLogs();
  };

  const handleExportXlsx = async () => {
    if (systemLogs.length === 0) {
      toast.error('No hay registros para exportar');
      return;
    }
    try {
      await exportBitacora({
        systemLogs,
        format: 'xlsx'
      });
      toast.success('Bitácora exportada a Excel (.xlsx)');
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar a Excel: ' + err.message);
    }
  };

  const handleExportCsv = async () => {
    if (systemLogs.length === 0) {
      toast.error('No hay registros para exportar');
      return;
    }
    try {
      await exportBitacora({
        systemLogs,
        format: 'csv'
      });
      toast.success('Bitácora exportada a CSV');
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar a CSV: ' + err.message);
    }
  };

  return (
    <div>
      <div className="topbar">
        <div>
          <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <FileText size={24} style={{ color: 'var(--color-primary)' }} /> Bitácora y Auditoría del Sistema
          </h1>
          <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem' }}>
            Registro cronológico inmutable de todas las acciones, inicios de sesión y modificaciones del sistema.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button className="btn btn-outline" onClick={loadLogs} disabled={loading} title="Actualizar">
            <RefreshCw size={16} className={loading ? 'spin' : ''} /> Actualizar
          </button>
          {allowExport && (
            <>
              <button className="btn btn-primary" onClick={handleExportXlsx} title="Exportar a Microsoft Excel">
                <FileSpreadsheet size={16} /> Excel (.xlsx)
              </button>
              <button className="btn btn-outline" onClick={handleExportCsv} title="Exportar a CSV estructurado">
                <Download size={16} /> CSV
              </button>
            </>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="card" style={{ marginBottom: '1.5rem', padding: '1rem 1.5rem' }}>
        <form onSubmit={handleSearchSubmit} style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', alignItems: 'flex-end' }}>
          <div className="form-group" style={{ flex: '2 1 min(100%, 200px)', minWidth: 0, marginBottom: 0 }}>
            <label className="form-label" style={{ fontSize: '0.75rem' }}>Buscar por usuario o detalle</label>
            <div style={{ position: 'relative' }}>
              <input
                type="text"
                className="form-input"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Ej: admin, producto, ajuste..."
                style={{ paddingLeft: '2.25rem' }}
              />
              <Search size={16} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-light)' }} />
            </div>
          </div>

          <div className="form-group" style={{ flex: '1 1 min(100%, 145px)', minWidth: 0, marginBottom: 0 }}>
            <label className="form-label" style={{ fontSize: '0.75rem' }}>Filtrar por Módulo</label>
            <select className="form-select" value={selectedModule} onChange={(e) => setSelectedModule(e.target.value)}>
              <option value="all">Todos los Módulos</option>
              <option value="auth">Autenticación (Login/Logout)</option>
              <option value="products">Productos</option>
              <option value="inventory-count">Toma de Inventario</option>
              <option value="movements">Movimientos</option>
              <option value="summary2">Resumen Diario (Cortes)</option>
              <option value="insurance">Corte de Seguro</option>
              <option value="email">Correo Corporativo</option>
              <option value="security-users">Usuarios</option>
              <option value="security-roles">Roles</option>
              <option value="security-access">Accesos y Permisos</option>
              <option value="security-sessions">Sesiones Activas</option>
              <option value="security-changelog">Historial de Cambios</option>
              <option value="settings">Configuración</option>
            </select>
          </div>

          <div className="form-group" style={{ flex: '1 1 min(100%, 145px)', minWidth: 0, marginBottom: 0 }}>
            <label className="form-label" style={{ fontSize: '0.75rem' }}>Filtrar por Acción</label>
            <select className="form-select" value={selectedAction} onChange={(e) => setSelectedAction(e.target.value)}>
              <option value="all">Todas las Acciones</option>
              {Object.keys(ACTION_COLORS).map((actionKey) => (
                <option key={actionKey} value={actionKey}>
                  {ACTION_LABELS[actionKey] || actionKey}
                </option>
              ))}
            </select>
          </div>

          <button type="submit" className="btn btn-primary" style={{ height: '38px' }}>
            <Search size={16} /> Buscar
          </button>
        </form>
      </div>

      {/* Logs Table */}
      <div className="card" style={{ padding: 0 }}>
        <div style={{ padding: '0.65rem 1rem', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', backgroundColor: 'var(--color-surface)' }}>
          <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)' }}>
            Mostrando <strong>{paginatedLogs.length}</strong> de <strong>{systemLogs.length}</strong> evento(s)
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
            <label htmlFor="logs-page-size" style={{ fontSize: '0.78rem', color: 'var(--color-text-light)' }}>Por página:</label>
            <select
              id="logs-page-size"
              className="form-select"
              value={String(pageSize)}
              onChange={(e) => {
                const v = e.target.value;
                setPageSize(v === 'all' ? 'all' : Number(v));
                setCurrentPage(1);
              }}
              style={{ width: 'auto', marginBottom: 0, minHeight: '30px', padding: '0.18rem 0.5rem', fontSize: '0.78rem' }}
            >
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="all">Todos</option>
            </select>
          </div>
        </div>
        <div className="table-container" style={{ border: 'none', boxShadow: 'none' }}>
          <table>
            <thead>
              <tr>
                <th style={{ width: '170px' }}>Fecha y Hora</th>
                <th style={{ width: '130px' }}>Usuario</th>
                <th style={{ width: '140px' }}>Acción</th>
                <th style={{ width: '130px' }}>Módulo</th>
                <th>Detalles de la Operación</th>
                <th style={{ width: '120px' }}>IP Origen</th>
              </tr>
            </thead>
            <tbody>
              {paginatedLogs.map(log => {
                const badgeClass = ACTION_COLORS[log.action] || 'badge-gray';
                return (
                  <tr key={log.id}>
                    <td style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', whiteSpace: 'nowrap' }}>
                      <Calendar size={12} style={{ verticalAlign: 'middle', marginRight: '0.25rem' }} />
                      {log.timestamp}
                    </td>
                    <td style={{ fontWeight: '600' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <User size={13} style={{ color: 'var(--color-primary)' }} />
                        {log.username}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${badgeClass}`} style={{ fontSize: '0.7rem' }}>
                        {log.action}
                      </span>
                    </td>
                    <td style={{ textTransform: 'capitalize', color: 'var(--color-text-light)', fontSize: '0.85rem' }}>
                      {log.module}
                    </td>
                    <td style={{ fontSize: '0.875rem' }}>
                      {log.details}
                    </td>
                    <td style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', fontFamily: 'monospace' }}>
                      {log.ip_address || '—'}
                    </td>
                  </tr>
                );
              })}
              {systemLogs.length === 0 && (
                <tr>
                  <td colSpan="6" style={{ textAlign: 'center', padding: '3rem', color: 'var(--color-text-light)' }}>
                    {loading ? 'Cargando eventos de la bitácora...' : 'No se encontraron registros con los filtros seleccionados.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {!isAllPages && totalPages > 1 && (
          <div style={{ padding: '0.7rem 1rem', borderTop: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', backgroundColor: 'var(--color-surface)' }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)' }}>
              Página <strong>{safePage}</strong> de <strong>{totalPages}</strong>
            </span>
            <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-outline"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                style={{ fontSize: '0.78rem', padding: '0.32rem 0.65rem' }}
              >
                <ChevronLeft size={14} /> Anterior
              </button>
              <button
                type="button"
                className="btn btn-outline"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                style={{ fontSize: '0.78rem', padding: '0.32rem 0.65rem' }}
              >
                Siguiente <ChevronRight size={14} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default SystemLog;
