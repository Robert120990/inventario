import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useInventory } from '../context/InventoryContext';
import {
  Package, ArrowRightLeft, TrendingUp, TrendingDown,
  ArrowDownLeft, ArrowUpRight, Search, Activity,
  Layers, CheckCircle2, Zap, Calendar, RefreshCw,
  AlertTriangle, ThermometerSnowflake, Receipt, ShieldAlert, ChevronRight
} from 'lucide-react';
import { formatDate } from '../utils/formatUtils';

const Dashboard = ({ onNavigate }) => {
  const {
    totalStock,
    products,
    movements,
    dailyCuts = [],
    insuranceCuts = [],
    systemLogs = [],
    recentFailedLogins = [],
    refreshData,
    canView
  } = useInventory();
  const [filterType, setFilterType] = useState('all'); // 'all', 'in', 'out'
  const [searchQuery, setSearchQuery] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshTimerRef = useRef(null);

  useEffect(() => () => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const allowProducts = canView('products');
  const allowMovements = canView('movements');
  const allowInventoryCount = canView('inventory-count');
  const allowSummary2 = canView('summary2');
  const allowInsurance = canView('insurance');
  const allowLogs = canView('security-logs');
  const allowChangelog = canView('security-changelog');

  // Current local date
  const now = new Date();
  const today = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-');

  const productsLookup = useMemo(() => {
    const byId = new Map();
    const bySku = new Map();
    (products || []).forEach((p) => {
      if (!p) return;
      if (p.id !== undefined && p.id !== null) byId.set(String(p.id), p);
      if (p.sku) bySku.set(String(p.sku).trim().toLowerCase(), p);
    });
    return { byId, bySku };
  }, [products]);

  const resolveProduct = (productId, sku) => {
    if (productId !== undefined && productId !== null) {
      const direct = productsLookup.byId.get(String(productId));
      if (direct) return direct;
      const byIdAsSku = productsLookup.bySku.get(String(productId).trim().toLowerCase());
      if (byIdAsSku) return byIdAsSku;
    }
    if (sku) {
      return productsLookup.bySku.get(String(sku).trim().toLowerCase()) || null;
    }
    return null;
  };

  const todaysMovements = useMemo(() => {
    return movements.filter(m => String(m?.date || '').slice(0, 10) === today);
  }, [movements, today]);

  // Flatten items for display
  const todaysItems = useMemo(() => {
    return todaysMovements.flatMap(mov =>
      (mov.items || []).map((item, idx) => ({
        ...item,
        id: `${mov.id}-${item.productId}-${idx}`,
        movementId: mov.id,
        date: mov.date,
        time: mov.timeStart,
        type: mov.type,
        ref: `${mov.refType || 'Ref'} #${mov.refNumber || mov.id}`,
        user: mov.auditUser || 'Sistema',
        notes: mov.notes || ''
      }))
    );
  }, [todaysMovements]);

  // Calculations for Today's Activity Flow
  const todayInUnits = useMemo(() => {
    return todaysItems
      .filter(i => i.type === 'in')
      .reduce((sum, i) => sum + (Number(i.qtyUnits) || 0), 0);
  }, [todaysItems]);

  const todayOutUnits = useMemo(() => {
    return todaysItems
      .filter(i => i.type === 'out')
      .reduce((sum, i) => sum + (Number(i.qtyUnits) || 0), 0);
  }, [todaysItems]);

  const netTodayUnits = todayInUnits - todayOutUnits;

  // Filtered items for the table
  const filteredItems = useMemo(() => {
    const q = searchQuery.toLowerCase();
    return todaysItems.filter(item => {
      const matchesType = filterType === 'all' || item.type === filterType;
      const product = productsLookup.byId.get(String(item.productId)) ||
        productsLookup.bySku.get(String(item.sku || item.productId || '').trim().toLowerCase());
      const prodText = product ? `${product.sku || ''} ${product.description || ''}`.toLowerCase() : '';
      const matchesSearch = q === '' ||
        prodText.includes(q) ||
        item.ref.toLowerCase().includes(q) ||
        item.user.toLowerCase().includes(q);
      return matchesType && matchesSearch;
    });
  }, [todaysItems, filterType, searchQuery, productsLookup]);

  const getProductName = (id, sku) => {
    const product = resolveProduct(id, sku);
    return product ? `${product.sku} - ${product.description}` : 'Referencia desconocida';
  };

  const getProductCategory = (id, sku) => {
    const product = resolveProduct(id, sku);
    return product?.category || 'General';
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await refreshData();
    } finally {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        setIsRefreshing(false);
      }, 500);
    }
  };

  // Dial Progress percentage calculation (ratio of active references / capacity estimation)
  const activeProductsCount = useMemo(() => (
    products.filter(p =>
      Number(p.stockUnits || 0) > 0 ||
      Number(p.stockPounds || 0) > 0 ||
      Number(p.stockBaskets || 0) > 0
    ).length
  ), [products]);
  const stockHealthPercent = products.length > 0
    ? Math.min(100, Math.round((activeProductsCount / products.length) * 100))
    : 100;

  // Centro de Alertas Operativas (temperaturas fuera de rango, cortes sin facturar en SIPE, SKUs agotados, accesos fallidos)
  const operationalAlerts = useMemo(() => {
    const alerts = [];
    const [ty, tm, td] = today.split('-').map(Number);
    const cutoff14Days = new Date(Date.UTC(ty, tm - 1, td - 14)).toISOString().slice(0, 10);

    // 1. Entradas recientes (últimos 14 días) con temperatura promedio > -14°C
    if (allowMovements) {
      const highTempMovs = (movements || []).filter((m) => {
        if (m.type !== 'in' || String(m.date || '').slice(0, 10) < cutoff14Days) return false;
        const temps = (m.items || [])
          .map((it) => it.temperature)
          .filter((t) => t !== null && t !== undefined && t !== '' && Number.isFinite(Number(t)))
          .map(Number);
        if (temps.length === 0) return false;
        const avg = temps.reduce((acc, v) => acc + v, 0) / temps.length;
        return avg > -14;
      });
      if (highTempMovs.length > 0) {
        const withoutPenalty = highTempMovs.filter(
          (m) => !(m.services || []).some((s) => String(s.description || '').toLowerCase().includes('temperatura'))
        ).length;
        alerts.push({
          id: 'high-temp',
          severity: withoutPenalty > 0 ? 'warning' : 'info',
          icon: 'temp',
          title: `${highTempMovs.length} entrada(s) con temperatura > -14°C (últimos 14 días)`,
          detail: withoutPenalty > 0
            ? `${withoutPenalty} de ellas aún no tienen servicio de recargo por temperatura registrado.`
            : 'Todas cuentan con recargo de temperatura registrado.',
          actionLabel: 'Revisar Movimientos',
          targetView: 'movements'
        });
      }
    }

    // 2. Cortes diarios cerrados pendientes de facturar en SIPE
    if (allowSummary2) {
      const unbilledDaily = (dailyCuts || []).filter((c) => {
        const st = String(c.dteStatus || c.dte_status || 'UNBILLED').toUpperCase();
        const hasCtrl = Boolean(c.dteNumeroControl || c.dte_numero_control || c.dteCodigoGeneracion || c.dte_codigo_generacion);
        return st === 'UNBILLED' && !hasCtrl;
      });
      if (unbilledDaily.length > 0) {
        alerts.push({
          id: 'unbilled-daily',
          severity: 'warning',
          icon: 'billing',
          title: `${unbilledDaily.length} corte(s) diario(s) pendiente(s) de facturar en SIPE`,
          detail: `Último sin DTE: ${unbilledDaily[0]?.title || unbilledDaily[0]?.startDate || 'Corte diario'}.`,
          actionLabel: 'Ir a Cortes Diarios',
          targetView: 'summary2'
        });
      }
    }

    // 3. Cortes de seguro sin facturar en SIPE
    if (allowInsurance && Array.isArray(insuranceCuts) && insuranceCuts.length > 0) {
      const unbilledIns = insuranceCuts.filter((c) => {
        const st = String(c.dteStatus || c.dte_status || 'UNBILLED').toUpperCase();
        const hasCtrl = Boolean(c.dteNumeroControl || c.dte_numero_control || c.dteCodigoGeneracion || c.dte_codigo_generacion);
        return st === 'UNBILLED' && !hasCtrl;
      });
      if (unbilledIns.length > 0) {
        alerts.push({
          id: 'unbilled-ins',
          severity: 'info',
          icon: 'billing',
          title: `${unbilledIns.length} corte(s) de seguro sin DTE emitido`,
          detail: `Último: ${unbilledIns[0]?.title || unbilledIns[0]?.cutoffDate || 'Corte de seguro'}.`,
          actionLabel: 'Ir a Seguros',
          targetView: 'insurance'
        });
      }
    }

    // 4. Productos sin existencias
    const zeroStockCount = products.length - activeProductsCount;
    if (allowProducts && zeroStockCount > 0) {
      alerts.push({
        id: 'zero-stock',
        severity: 'info',
        icon: 'stock',
        title: `${zeroStockCount} referencia(s) SKU sin existencias`,
        detail: `${activeProductsCount} de ${products.length} productos tienen inventario disponible.`,
        actionLabel: 'Ver Catálogo',
        targetView: 'products'
      });
    }

    // 5. Intentos fallidos de inicio de sesión recientes en bitácora o bootstrap
    if (allowLogs) {
      const failedFromLogs = Array.isArray(systemLogs)
        ? systemLogs.filter((l) => l.action === 'LOGIN_FAILED')
        : [];
      const failedLogins = failedFromLogs.length > 0
        ? failedFromLogs
        : (Array.isArray(recentFailedLogins) ? recentFailedLogins : []);
      if (failedLogins.length >= 3) {
        alerts.push({
          id: 'failed-logins',
          severity: 'danger',
          icon: 'security',
          title: `${failedLogins.length} intentos fallidos de inicio de sesión en bitácora`,
          detail: `Último usuario: ${failedLogins[0]?.username || 'Desconocido'} (${failedLogins[0]?.timestamp || ''}).`,
          actionLabel: 'Revisar Bitácora',
          targetView: 'security-logs'
        });
      }
    }

    return alerts;
  }, [today, allowMovements, allowSummary2, allowInsurance, allowProducts, allowLogs, movements, dailyCuts, insuranceCuts, products.length, activeProductsCount, systemLogs, recentFailedLogins]);

  return (
    <div style={{ width: '100%', minWidth: 0, maxWidth: '1400px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '2rem' }}>
      
      {/* Stitch Editorial Header Section */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: '1.5rem' }}>
          <div style={{ maxWidth: '720px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.75rem' }}>
              <span className="badge badge-primary" style={{ fontWeight: '700', padding: '0.35rem 0.85rem' }}>
                <span className="status-dot" style={{ backgroundColor: 'var(--color-primary-glow)', boxShadow: '0 0 8px var(--color-primary-glow)' }}></span>
                SISTEMA OPERATIVO
              </span>
              <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                <Calendar size={14} /> {formatDate(today)}
              </span>
            </div>
            <h1 className="font-headline" style={{ fontSize: 'clamp(1.6rem, 5vw, 2.5rem)', fontWeight: '700', letterSpacing: '-0.04em', lineHeight: '1.15', color: 'var(--color-text)' }}>
              Centro de Control
            </h1>
            <p style={{ color: 'var(--color-text-light)', fontSize: 'clamp(0.9rem, 2.5vw, 1.05rem)', marginTop: '0.5rem', fontWeight: '400', lineHeight: '1.5' }}>
              Gestión inteligente de existencias y flujo logístico en tiempo real.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <button
              onClick={handleRefresh}
              className="btn btn-outline"
              disabled={isRefreshing}
              style={{ padding: '0.65rem 1rem', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}
              title="Sincronizar datos"
            >
              <RefreshCw size={16} className={isRefreshing ? 'spin-icon' : ''} style={{ transition: 'transform 0.5s' }} />
              <span>{isRefreshing ? 'Actualizando...' : 'Sincronizar'}</span>
            </button>
            {onNavigate && allowMovements && (
              <button
                type="button"
                onClick={() => onNavigate('movements')}
                className="btn btn-primary"
                style={{ padding: '0.65rem 1.25rem', fontSize: '0.875rem', fontWeight: '600' }}
              >
                <ArrowRightLeft size={16} />
                <span>Nuevo Movimiento</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Asymmetric Bento Grid (Stitch Luminous Dial & Activity Flow) */}
      <div className="bento-grid">
        
        {/* Featured Dial Card (Col 8) */}
        <div className="col-span-8 card" style={{ padding: 'clamp(1.25rem, 3vw, 2rem)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', position: 'relative', overflow: 'hidden', minHeight: '320px' }}>
          {/* Ambient Radial Blur Glow */}
          <div className="luminous-glow" style={{ top: '-10%', right: '-5%', width: '320px', height: '320px' }}></div>
          
          <div style={{ position: 'relative', zIndex: 2, display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '1.5rem' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxWidth: '360px', flex: '1 1 240px' }}>
              <span className="font-label" style={{ fontSize: '0.75rem', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--color-primary)' }}>
                Balance de Existencias
              </span>
              <h2 className="font-headline" style={{ fontSize: 'clamp(1.35rem, 4vw, 1.75rem)', fontWeight: '700', lineHeight: '1.2' }}>
                Disponibilidad Global
              </h2>
              <p style={{ fontSize: '0.9rem', color: 'var(--color-text-light)', lineHeight: '1.5' }}>
                Monitoreo activo sobre <strong style={{ color: 'var(--color-text)' }}>{products.length} referencias</strong> registradas en el catálogo.
              </p>
              
              <div style={{ marginTop: '1rem', display: 'flex', gap: '1.5rem', flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Con Stock</div>
                  <div className="font-headline" style={{ fontSize: '1.35rem', fontWeight: '700', color: 'var(--color-primary)' }}>
                    {activeProductsCount} <span style={{ fontSize: '0.8rem', fontWeight: '500', color: 'var(--color-text-light)' }}>SKUs</span>
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Sin Stock</div>
                  <div className="font-headline" style={{ fontSize: '1.35rem', fontWeight: '700', color: products.length - activeProductsCount > 0 ? 'var(--color-warning)' : 'var(--color-text-light)' }}>
                    {products.length - activeProductsCount} <span style={{ fontSize: '0.8rem', fontWeight: '500', color: 'var(--color-text-light)' }}>SKUs</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Luminous Engine Circular Dial Widget */}
            <div className="luminous-dial-container" style={{ width: 'min(220px, 100%)', height: '220px', margin: '0 auto' }}>
              <svg style={{ width: '100%', height: '100%', transform: 'rotate(-90deg)' }} viewBox="0 0 100 100">
                {/* Background Ring */}
                <circle
                  cx="50"
                  cy="50"
                  r="40"
                  fill="transparent"
                  stroke="var(--color-card-muted)"
                  strokeWidth="8"
                />
                {/* Energy Ring: Stock Units */}
                <circle
                  cx="50"
                  cy="50"
                  r="40"
                  fill="transparent"
                  stroke="var(--color-primary)"
                  strokeWidth="8"
                  strokeDasharray="251.2"
                  strokeDashoffset={251.2 - (251.2 * stockHealthPercent) / 100}
                  strokeLinecap="round"
                  style={{ transition: 'stroke-dashoffset 1s ease' }}
                />
              </svg>
              
              {/* Dial Center Info */}
              <div style={{ position: 'absolute', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                <span className="font-headline" style={{ fontSize: 'clamp(1.6rem, 5vw, 2.1rem)', fontWeight: '800', lineHeight: '1', color: 'var(--color-text)' }}>
                  {totalStock >= 10000 ? `${(totalStock / 1000).toFixed(1)}k` : totalStock.toLocaleString()}
                </span>
                <span style={{ fontSize: '0.7rem', fontWeight: '700', color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginTop: '0.2rem' }}>
                  Unid. Totales
                </span>
                <div style={{ marginTop: '0.35rem', display: 'inline-flex', alignItems: 'center', gap: '0.2rem', padding: '0.15rem 0.5rem', borderRadius: '999px', background: 'var(--color-surface)', fontSize: '0.7rem', fontWeight: '700', color: 'var(--color-primary)' }}>
                  <Zap size={11} /> {stockHealthPercent}% Salud
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Metas */}
          <div style={{ position: 'relative', zIndex: 2, marginTop: '1.75rem', paddingTop: '1.25rem', borderTop: '1px solid var(--color-border-subtle)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '1rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '1.25rem', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: 'var(--color-primary)' }}></div>
                <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)' }}>Entradas Hoy: <strong style={{ color: 'var(--color-text)' }}>+{todayInUnits.toLocaleString()}</strong></span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: 'var(--color-secondary)' }}></div>
                <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)' }}>Salidas Hoy: <strong style={{ color: 'var(--color-text)' }}>-{todayOutUnits.toLocaleString()}</strong></span>
              </div>
            </div>
            <div className="font-headline" style={{ fontSize: '0.9rem', fontWeight: '700', color: netTodayUnits >= 0 ? 'var(--color-success)' : 'var(--color-danger)', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              {netTodayUnits >= 0 ? <TrendingUp size={16} /> : <TrendingDown size={16} />}
              <span>Delta Diario: {netTodayUnits >= 0 ? `+${netTodayUnits}` : netTodayUnits} unid.</span>
            </div>
          </div>
        </div>

        {/* Side Flow Card: Quick Actions & Live Stream (Col 4) */}
        <div className="col-span-4 card" style={{ padding: 'clamp(1.25rem, 3vw, 2rem)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <span className="font-label" style={{ fontSize: '0.75rem', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--color-secondary)' }}>
                Flujo Operativo
              </span>
              <span className="badge badge-primary" style={{ fontSize: '0.7rem', padding: '0.2rem 0.5rem' }}>
                {todaysMovements.length} Mov. Hoy
              </span>
            </div>
            
            <h3 className="font-headline" style={{ fontSize: '1.4rem', fontWeight: '700', marginBottom: '0.5rem', color: 'var(--color-text)' }}>
              Acciones de Control
            </h3>
            <p style={{ fontSize: '0.85rem', color: 'var(--color-text-light)', marginBottom: '1.5rem', lineHeight: '1.4' }}>
              Acceso rápido a las operaciones logísticas y consultas del almacén.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {onNavigate && (
                <>
                  {allowProducts && (
                    <button
                      type="button"
                      onClick={() => onNavigate('products')}
                      className="btn btn-outline"
                      style={{ justifyContent: 'space-between', width: '100%', padding: '0.75rem 1rem', borderRadius: 'var(--radius)' }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontWeight: '600' }}>
                        <Package size={17} style={{ color: 'var(--color-primary)' }} />
                        <span>Catálogo de Productos</span>
                      </span>
                      <span className="badge badge-gray">{products.length}</span>
                    </button>
                  )}

                  {allowMovements && (
                    <button
                      type="button"
                      onClick={() => onNavigate('movements')}
                      className="btn btn-outline"
                      style={{ justifyContent: 'space-between', width: '100%', padding: '0.75rem 1rem', borderRadius: 'var(--radius)' }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontWeight: '600' }}>
                        <ArrowRightLeft size={17} style={{ color: 'var(--color-secondary)' }} />
                        <span>Historial de Movimientos</span>
                      </span>
                      <span className="badge badge-gray">{movements.length}</span>
                    </button>
                  )}

                  {allowInventoryCount && (
                    <button
                      type="button"
                      onClick={() => onNavigate('inventory-count')}
                      className="btn btn-outline"
                      style={{ justifyContent: 'space-between', width: '100%', padding: '0.75rem 1rem', borderRadius: 'var(--radius)' }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontWeight: '600' }}>
                        <CheckCircle2 size={17} style={{ color: 'var(--color-success)' }} />
                        <span>Toma de Inventario Físico</span>
                      </span>
                      <span className="badge badge-primary" style={{ fontSize: '0.7rem' }}>Auditoría</span>
                    </button>
                  )}

                  {allowChangelog && (
                    <button
                      type="button"
                      onClick={() => onNavigate('security-changelog')}
                      className="btn btn-outline"
                      style={{ justifyContent: 'space-between', width: '100%', padding: '0.75rem 1rem', borderRadius: 'var(--radius)' }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontWeight: '600' }}>
                        <Layers size={17} style={{ color: 'var(--color-primary)' }} />
                        <span>Historial de Cambios</span>
                      </span>
                      <span className="badge badge-gray">Novedades</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          <div style={{ marginTop: '1.5rem', padding: '1rem', borderRadius: 'var(--radius)', background: 'var(--color-card)', border: '1px solid var(--color-border-subtle)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.75rem', fontWeight: '600', color: 'var(--color-text-muted)', marginBottom: '0.25rem' }}>
              <Activity size={14} style={{ color: 'var(--color-primary)' }} /> RESUMEN DE ACTIVIDAD
            </div>
            <div style={{ fontSize: '0.85rem', color: 'var(--color-text)' }}>
              {todaysMovements.length > 0
                ? `${todaysMovements.length} documentos procesados con un total de ${todaysItems.length} líneas de producto.`
                : 'No se registran movimientos el día de hoy hasta el momento.'}
            </div>
          </div>
        </div>

      </div>

      {/* Centro de Alertas Operativas */}
      <div className="card" style={{ padding: '1rem 1.25rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', marginBottom: operationalAlerts.length > 0 ? '0.85rem' : 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <AlertTriangle size={18} style={{ color: operationalAlerts.length > 0 ? 'var(--color-warning)' : 'var(--color-success)' }} />
            <h2 className="font-headline" style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>
              Centro de Alertas Operativas
            </h2>
          </div>
          <span className={`badge ${operationalAlerts.length > 0 ? 'badge-warning' : 'badge-success'}`}>
            {operationalAlerts.length > 0 ? `${operationalAlerts.length} pendiente(s)` : 'Todo en orden'}
          </span>
        </div>

        {operationalAlerts.length === 0 ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--color-text-light)', marginTop: '0.35rem' }}>
            No se detectan alertas críticas de temperatura, facturación SIPE o seguridad en este momento.
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: '0.75rem' }}>
            {operationalAlerts.map((al) => {
              const borderCol = al.severity === 'danger'
                ? 'rgba(239, 68, 68, 0.35)'
                : (al.severity === 'warning' ? 'rgba(245, 158, 11, 0.35)' : 'var(--color-border)');
              const bgCol = al.severity === 'danger'
                ? 'rgba(239, 68, 68, 0.06)'
                : (al.severity === 'warning' ? 'rgba(245, 158, 11, 0.06)' : 'var(--color-surface)');
              const iconCol = al.severity === 'danger'
                ? 'var(--color-danger)'
                : (al.severity === 'warning' ? 'var(--color-warning)' : 'var(--color-primary)');

              return (
                <div
                  key={al.id}
                  style={{
                    padding: '0.75rem 0.9rem',
                    borderRadius: 'var(--radius)',
                    border: `1px solid ${borderCol}`,
                    backgroundColor: bgCol,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '0.55rem'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.55rem' }}>
                    <span style={{ color: iconCol, marginTop: '2px', flexShrink: 0 }}>
                      {al.icon === 'temp' && <ThermometerSnowflake size={17} />}
                      {al.icon === 'billing' && <Receipt size={17} />}
                      {al.icon === 'security' && <ShieldAlert size={17} />}
                      {al.icon === 'stock' && <Package size={17} />}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '0.84rem', lineHeight: 1.3 }}>{al.title}</div>
                      <div style={{ fontSize: '0.76rem', color: 'var(--color-text-light)', marginTop: '0.2rem', lineHeight: 1.35 }}>{al.detail}</div>
                    </div>
                  </div>
                  {onNavigate && (
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={() => onNavigate(al.targetView)}
                      style={{ alignSelf: 'flex-start', fontSize: '0.75rem', padding: '0.26rem 0.65rem', minHeight: '30px' }}
                    >
                      {al.actionLabel} <ChevronRight size={13} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3 Metric Summary Cards */}
      <div className="grid grid-cols-3">
        <div className="card stat-card" style={{ padding: '1.25rem 1.5rem' }}>
          <div className="stat-icon" style={{ backgroundColor: 'rgba(0, 109, 50, 0.1)', color: 'var(--color-primary)' }}>
            <Package size={24} />
          </div>
          <div className="stat-content">
            <h3>Total Referencias (SKU)</h3>
            <p className="font-headline">{products.length}</p>
          </div>
        </div>

        <div className="card stat-card" style={{ padding: '1.25rem 1.5rem' }}>
          <div className="stat-icon" style={{ backgroundColor: 'rgba(0, 89, 187, 0.1)', color: 'var(--color-secondary)' }}>
            <TrendingUp size={24} />
          </div>
          <div className="stat-content">
            <h3>Stock Físico Global</h3>
            <p className="font-headline">{totalStock.toLocaleString()}</p>
          </div>
        </div>

        <div className="card stat-card" style={{ padding: '1.25rem 1.5rem' }}>
          <div className="stat-icon" style={{ backgroundColor: 'rgba(180, 83, 9, 0.1)', color: 'var(--color-warning)' }}>
            <ArrowRightLeft size={24} />
          </div>
          <div className="stat-content">
            <h3>Movimientos Totales</h3>
            <p className="font-headline">{movements.length}</p>
          </div>
        </div>
      </div>

      {/* Today's Activity Table with Stitch Flow Architecture */}
      <div className="card card-flush" style={{ padding: 0, overflow: 'hidden', width: '100%', minWidth: 0 }}>
        {/* Table Header Controls */}
        <div style={{ padding: 'clamp(0.95rem, 2.5vw, 1.25rem) clamp(0.9rem, 2.5vw, 1.5rem)', borderBottom: '1px solid var(--color-border)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.85rem', background: 'var(--color-surface)', minWidth: 0 }}>
          <div style={{ minWidth: 0, flex: '1 1 240px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <h2 className="font-headline" style={{ fontSize: 'clamp(1.15rem, 3.5vw, 1.35rem)', fontWeight: '700', color: 'var(--color-text)' }}>
                Actividad de Hoy
              </h2>
              <span className="badge badge-primary">{todaysItems.length} registros</span>
            </div>
            <p style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', marginTop: '0.2rem', wordBreak: 'break-word' }}>
              Detalle en tiempo real de entradas y salidas para el día {formatDate(today)}
            </p>
          </div>

          {/* Filters & Search */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap', flex: '1 1 300px', minWidth: 0, maxWidth: '100%', justifyContent: 'flex-start' }}>
            {/* Filter Pills */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.15rem', maxWidth: '100%', background: 'var(--color-card)', padding: '0.25rem', borderRadius: 'var(--radius)', border: '1px solid var(--color-border)' }}>
              <button
                type="button"
                onClick={() => setFilterType('all')}
                style={{
                  padding: '0.35rem 0.65rem',
                  fontSize: '0.75rem',
                  fontWeight: '600',
                  border: 'none',
                  borderRadius: 'calc(var(--radius) - 4px)',
                  background: filterType === 'all' ? 'var(--color-primary)' : 'transparent',
                  color: filterType === 'all' ? 'var(--color-on-primary, #ffffff)' : 'var(--color-text-light)',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  transition: 'var(--transition)'
                }}
              >
                Todos ({todaysItems.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterType('in')}
                style={{
                  padding: '0.35rem 0.65rem',
                  fontSize: '0.75rem',
                  fontWeight: '600',
                  border: 'none',
                  borderRadius: 'calc(var(--radius) - 4px)',
                  background: filterType === 'in' ? 'var(--color-success)' : 'transparent',
                  color: filterType === 'in' ? 'var(--color-on-success, #ffffff)' : 'var(--color-text-light)',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  transition: 'var(--transition)'
                }}
              >
                Entradas ({todaysItems.filter(i => i.type === 'in').length})
              </button>
              <button
                type="button"
                onClick={() => setFilterType('out')}
                style={{
                  padding: '0.35rem 0.65rem',
                  fontSize: '0.75rem',
                  fontWeight: '600',
                  border: 'none',
                  borderRadius: 'calc(var(--radius) - 4px)',
                  background: filterType === 'out' ? 'var(--color-danger)' : 'transparent',
                  color: filterType === 'out' ? 'var(--color-on-danger, #ffffff)' : 'var(--color-text-light)',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  transition: 'var(--transition)'
                }}
              >
                Salidas ({todaysItems.filter(i => i.type === 'out').length})
              </button>
            </div>

            {/* Quick Search Input */}
            <div style={{ position: 'relative', minWidth: 0, flex: '1 1 min(100%, 160px)', maxWidth: '100%' }}>
              <Search size={15} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)', pointerEvents: 'none' }} />
              <input
                type="text"
                className="form-input"
                aria-label="Buscar en la actividad del día"
                placeholder="Buscar en el día..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{
                  width: '100%',
                  padding: '0.45rem 0.75rem 0.45rem 2.2rem',
                  background: 'var(--color-card)',
                  marginBottom: 0
                }}
              />
            </div>
          </div>
        </div>

        {filteredItems.length > 0 && (
          <div
            className="show-on-mobile"
            style={{
              padding: '0.42rem 0.9rem',
              fontSize: '0.73rem',
              fontWeight: 600,
              color: 'var(--color-primary)',
              backgroundColor: 'rgba(0, 109, 50, 0.06)',
              borderBottom: '1px solid var(--color-border)'
            }}
          >
            Desliza horizontalmente la tabla para ver unidades, libras, cestas y responsable ↔
          </div>
        )}

        {/* Table View */}
        <div
          className="table-container table-scroll-both"
          style={{
            width: '100%',
            maxWidth: '100%',
            overflowX: 'auto',
            WebkitOverflowScrolling: 'touch',
            border: 'none',
            borderRadius: '0',
            boxShadow: 'none',
            margin: 0
          }}
        >
          <table style={{ width: '100%', minWidth: '720px' }}>
            <thead>
              <tr>
                <th style={{ whiteSpace: 'nowrap' }}>Hora</th>
                <th style={{ whiteSpace: 'nowrap' }}>Referencia</th>
                <th style={{ minWidth: '185px' }}>Producto / SKU</th>
                <th style={{ whiteSpace: 'nowrap' }}>Tipo</th>
                <th style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>Unidades</th>
                <th style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>Libras</th>
                <th style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>Cestas</th>
                <th style={{ whiteSpace: 'nowrap' }}>Responsable</th>
              </tr>
            </thead>
            <tbody>
              {filteredItems.length === 0 ? (
                <tr>
                  <td colSpan="8" style={{ textAlign: 'center', padding: '3.5rem 1rem', color: 'var(--color-text-light)' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem' }}>
                      <div style={{ width: '48px', height: '48px', borderRadius: '50%', background: 'var(--color-surface)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-text-muted)' }}>
                        <Activity size={24} />
                      </div>
                      <span className="font-headline" style={{ fontSize: '1.1rem', fontWeight: '600', color: 'var(--color-text)' }}>
                        {todaysItems.length === 0 ? 'Sin movimientos registrados hoy' : 'No hay registros que coincidan con la búsqueda'}
                      </span>
                      <span style={{ fontSize: '0.85rem' }}>
                        {todaysItems.length === 0 ? 'Las operaciones registradas hoy se visualizarán en este panel en tiempo real.' : 'Intenta cambiando los filtros o el término de búsqueda.'}
                      </span>
                    </div>
                  </td>
                </tr>
              ) : (
                filteredItems.map(item => (
                  <tr key={item.id}>
                    <td style={{ color: 'var(--color-text-muted)', fontSize: '0.8rem', fontFamily: 'monospace', whiteSpace: 'nowrap' }}>
                      {item.time || '--:--'}
                    </td>
                    <td style={{ fontWeight: '600', color: 'var(--color-text)', whiteSpace: 'nowrap' }}>
                      {item.ref}
                    </td>
                    <td style={{ minWidth: '185px' }}>
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        <span style={{ fontWeight: '600', color: 'var(--color-text)' }}>
                          {getProductName(item.productId)}
                        </span>
                        <span style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                          {getProductCategory(item.productId)}
                        </span>
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span className={`badge ${item.type === 'in' ? 'badge-success' : 'badge-danger'}`} style={{ whiteSpace: 'nowrap' }}>
                        {item.type === 'in' ? <ArrowDownLeft size={13} /> : <ArrowUpRight size={13} />}
                        {item.type === 'in' ? 'Entrada' : 'Salida'}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right', fontWeight: '700', fontFamily: 'var(--font-headline)', fontSize: '1rem', color: item.type === 'in' ? 'var(--color-success)' : 'var(--color-danger)', whiteSpace: 'nowrap' }}>
                      {item.type === 'in' ? `+${item.qtyUnits}` : `-${item.qtyUnits}`}
                    </td>
                    <td style={{ textAlign: 'right', color: 'var(--color-text-light)', whiteSpace: 'nowrap' }}>
                      {item.qtyPounds ? Number(item.qtyPounds).toLocaleString() : '-'}
                    </td>
                    <td style={{ textAlign: 'right', color: 'var(--color-text-light)', whiteSpace: 'nowrap' }}>
                      {item.qtyBaskets ? Number(item.qtyBaskets).toLocaleString() : '-'}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', padding: '0.2rem 0.5rem', background: 'var(--color-surface)', borderRadius: '999px', fontSize: '0.75rem', fontWeight: '500', whiteSpace: 'nowrap' }}>
                        <span style={{ width: '18px', height: '18px', borderRadius: '50%', background: 'var(--color-primary)', color: 'var(--color-on-primary, #ffffff)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.65rem', fontWeight: '700', flexShrink: 0 }}>
                          {(item.user || 'U').charAt(0).toUpperCase()}
                        </span>
                        <span>{item.user}</span>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

    </div>
  );
};

export default Dashboard;
