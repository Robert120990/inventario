import React, { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import { Menu, ShieldAlert } from 'lucide-react';
import Sidebar from './components/Sidebar';
import { Toaster, toast } from 'react-hot-toast';
import Dashboard from './components/Dashboard';
import { InventoryProvider, useInventory } from './context/InventoryContext';
import Login from './components/Login/Login';
import { ThemeToggle } from './components/Theme/ThemeToggle';
import UpdateNotifier from './components/Common/UpdateNotifier';
import EmailPushWatcher from './components/Email/EmailPushWatcher';
import OnDemand from './components/Common/OnDemand';
import ErrorBoundary from './components/Common/ErrorBoundary';
import DailyCutsHistoryModal from './components/Summary/DailyCutsHistoryModal';
import { ConfirmDialogHost } from './components/Common/ConfirmDialog';
import { APP_DISPLAY_VERSION, APP_BUILD_NUMBER, APP_COMMIT_HASH } from './config/version';
import './App.css';

// Lazy loading de módulos para optimización de bundle y carga ultra-rápida (Code-Splitting)
const ProductList = lazy(() => import('./components/Products/ProductList'));
const MovementList = lazy(() => import('./components/Movements/MovementList'));
const Summary = lazy(() => import('./components/Summary/Summary'));
const Summary2 = lazy(() => import('./components/Summary/Summary2'));
const InsuranceReport = lazy(() => import('./components/Insurance/InsuranceReport'));
const InventoryCount = lazy(() => import('./components/Inventory/InventoryCount'));
const Settings = lazy(() => import('./components/Settings/Settings'));
const UserList = lazy(() => import('./components/Users/UserList'));
const UserAccess = lazy(() => import('./components/Security/UserAccess/UserAccess'));
const RoleList = lazy(() => import('./components/Security/Roles/RoleList'));
const SystemLog = lazy(() => import('./components/Security/Audit/SystemLog'));
const ConnectedUsers = lazy(() => import('./components/Security/Sessions/ConnectedUsers'));
const ChangeHistory = lazy(() => import('./components/Security/Changelog/ChangeHistory'));
const NotificationCenter = lazy(() => import('./components/Security/Notifications/NotificationCenter'));
const UserManual = lazy(() => import('./components/Security/Manual/UserManual'));
const EmailClient = lazy(() => import('./components/Email/EmailClient'));
const MyProfileModal = lazy(() => import('./components/Security/Profile/MyProfileModal'));

// Cola escalonada de módulos secundarios filtrada por permisos RBAC para disponibilidad offline OnDemand
const OFFLINE_LAZY_MODULES = [
  { perm: 'products', load: () => import('./components/Products/ProductList') },
  { perm: 'movements', load: () => import('./components/Movements/MovementList') },
  { perm: 'inventory-count', load: () => import('./components/Inventory/InventoryCount') },
  { perm: 'summary', load: () => import('./components/Summary/Summary') },
  { perm: 'summary2', load: () => import('./components/Summary/Summary2') },
  { perm: 'insurance', load: () => import('./components/Insurance/InsuranceReport') },
  { perm: 'email', load: () => import('./components/Email/EmailClient') },
  { perm: 'security-users', load: () => import('./components/Users/UserList') },
  { perm: 'security-access', load: () => import('./components/Security/UserAccess/UserAccess') },
  { perm: 'security-roles', load: () => import('./components/Security/Roles/RoleList') },
  { perm: 'security-logs', load: () => import('./components/Security/Audit/SystemLog') },
  { perm: 'security-sessions', load: () => import('./components/Security/Sessions/ConnectedUsers') },
  { perm: 'security-changelog', load: () => import('./components/Security/Changelog/ChangeHistory') },
  { perm: 'security-notifications', load: () => import('./components/Security/Notifications/NotificationCenter') },
  { perm: 'security-manual', load: () => import('./components/Security/Manual/UserManual') },
  { perm: 'settings', load: () => import('./components/Settings/Settings') }
];

function ViewLoader() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '360px', gap: '1rem' }}>
      <div style={{ width: '38px', height: '38px', border: '3px solid rgba(59, 130, 246, 0.15)', borderTopColor: 'var(--color-primary)', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }}></div>
      <span style={{ fontSize: '0.875rem', color: 'var(--color-text-light)', fontWeight: '500' }}>Cargando módulo...</span>
    </div>
  );
}

function AppContent() {
  const { 
    currentUser, 
    loading, 
    refreshData, 
    refreshModule, 
    canView,
    cutHistoryModalOpen,
    closeCutHistoryModal,
    fetchDailyCutById,
    selectedCutForSummary,
    setSelectedCutForSummary,
    activeDailyCutId
  } = useInventory();
  const [currentView, setCurrentView] = useState('dashboard');
  const [targetAccessUserId, setTargetAccessUserId] = useState(null);
  const [pendingMovementDraft, setPendingMovementDraft] = useState(null);
  const [emailLaunchIntent, setEmailLaunchIntent] = useState(null);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  const canViewRef = useRef(canView);
  const preloadedPermsRef = useRef(new Set());
  const lastRefreshedViewRef = useRef({ userId: null, view: null });

  const handleNavigate = useCallback((view) => {
    setCurrentView(view);
    setIsMobileMenuOpen(false);
  }, []);

  useEffect(() => {
    canViewRef.current = canView;
  }, [canView]);

  // Precargar módulos permitidos por RBAC uno por uno en tiempos ociosos (requestIdleCallback)
  useEffect(() => {
    if (!currentUser?.id) {
      preloadedPermsRef.current.clear();
      return undefined;
    }

    let cancelled = false;
    let idleHandle = null;
    let fallbackTimeout = null;

    const scheduleIdleStep = (cb) => {
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        idleHandle = window.requestIdleCallback(cb, { timeout: 1500 });
      } else {
        fallbackTimeout = setTimeout(cb, 180);
      }
    };

    const clearIdleStep = () => {
      if (idleHandle !== null && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleHandle);
        idleHandle = null;
      }
      if (fallbackTimeout !== null) {
        clearTimeout(fallbackTimeout);
        fallbackTimeout = null;
      }
    };

    const settleTimer = setTimeout(() => {
      if (cancelled) return;
      const checkCanView = canViewRef.current;
      const allowedQueue = OFFLINE_LAZY_MODULES.filter(
        (entry) =>
          (!entry.perm || checkCanView(entry.perm)) &&
          !preloadedPermsRef.current.has(entry.perm || '__public__')
      );

      let index = 0;
      const loadNextModule = () => {
        idleHandle = null;
        fallbackTimeout = null;
        if (cancelled || index >= allowedQueue.length) return;
        const entry = allowedQueue[index++];
        entry
          .load()
          .then(() => {
            preloadedPermsRef.current.add(entry.perm || '__public__');
          })
          .catch(() => {})
          .finally(() => {
            if (!cancelled && index < allowedQueue.length) {
              scheduleIdleStep(loadNextModule);
            }
          });
      };

      if (allowedQueue.length > 0) {
        scheduleIdleStep(loadNextModule);
      }
    }, 2000);

    return () => {
      cancelled = true;
      clearTimeout(settleTimer);
      clearIdleStep();
    };
  }, [currentUser?.id, currentUser?.role, currentUser?.role_id, currentUser?.permissions]);

  const handleSelectCutFromModal = async (cutSummary) => {
    if (!canView('summary2')) return;
    try {
      const fullCut = await fetchDailyCutById(cutSummary.id);
      const targetCut = fullCut || cutSummary;
      if (targetCut) {
        setSelectedCutForSummary(targetCut);
        closeCutHistoryModal();
        handleNavigate('summary2');
      }
    } catch (e) {
      console.error('Error al cargar corte seleccionado:', e);
    }
  };

  // Refresh granular module data whenever the view or authenticated user changes without duplicate calls
  useEffect(() => {
    const userId = currentUser?.id || null;
    if (!userId) {
      lastRefreshedViewRef.current = { userId: null, view: null };
      return;
    }
    if (
      lastRefreshedViewRef.current.userId === userId &&
      lastRefreshedViewRef.current.view === currentView
    ) {
      return;
    }
    const isInitialUserMount = lastRefreshedViewRef.current.userId !== userId;
    lastRefreshedViewRef.current = { userId, view: currentView };
    if (isInitialUserMount && currentView === 'dashboard') {
      return;
    }
    refreshModule(currentView);
  }, [currentView, currentUser?.id, refreshModule]);

  if (loading) {
    return (
      <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: 'var(--color-bg)' }}>
        <div style={{ textAlign: 'center' }}>
          <div style={{ width: '40px', height: '40px', border: '4px solid rgba(255,255,255,0.1)', borderTopColor: 'var(--color-primary)', borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto 1rem' }}></div>
          <p style={{ color: 'var(--color-text-light)', marginBottom: '1rem' }}>Cargando datos del servidor...</p>
          <button 
            onClick={() => refreshData()}
            style={{ padding: '0.5rem 1rem', background: 'rgba(255,255,255,0.05)', border: '1px solid var(--color-border)', borderRadius: '4px', color: 'var(--color-text-light)', cursor: 'pointer', fontSize: '0.8rem' }}
          >
            Reintentar
          </button>
        </div>
        <style>{`
          @keyframes spin { to { transform: rotate(360deg); } }
        `}</style>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <>
        <div style={{ maxWidth: '900px', margin: '1rem auto 0', padding: '0 1rem' }}>
          <OnDemand />
        </div>
        <Login />
      </>
    );
  }

  const renderView = () => {
    const goHome = () => handleNavigate('dashboard');
    const allowDashboard = canView('dashboard');
    switch (currentView) {
      case 'dashboard':
        return allowDashboard ? <Dashboard onNavigate={handleNavigate} /> : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'products':
        return canView('products') ? <ProductList /> : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'movements':
        return canView('movements') ? (
          <MovementList
            initialDraft={pendingMovementDraft}
            onDraftConsumed={() => setPendingMovementDraft(null)}
          />
        ) : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'inventory-count':
        return canView('inventory-count') ? <InventoryCount /> : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'summary':
        return canView('summary') ? <Summary /> : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'summary2':
      case 'cut-history':
        return canView('summary2') ? <Summary2 /> : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'insurance':
        return canView('insurance') ? <InsuranceReport /> : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      
      // Granular Security Module Routes
      case 'security-users':
      case 'users':
        return canView('security-users') 
          ? <UserList onConfigureAccess={(u) => { if (canView('security-access')) { setTargetAccessUserId(u.id); handleNavigate('security-access'); } }} /> 
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'security-access':
        return canView('security-access') 
          ? <UserAccess initialSelectedUserId={targetAccessUserId} /> 
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'security-roles':
        return canView('security-roles') 
          ? <RoleList /> 
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'security-logs':
        return canView('security-logs') 
          ? <SystemLog /> 
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'security-sessions':
        return canView('security-sessions') 
          ? <ConnectedUsers /> 
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'security-changelog':
        return canView('security-changelog')
          ? <ChangeHistory />
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'security-notifications':
        return canView('security-notifications')
          ? <NotificationCenter />
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      case 'security-manual':
        return canView('security-manual')
          ? <UserManual />
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;

      case 'email':
        return canView('email')
          ? (
            <EmailClient
              initialIntent={emailLaunchIntent}
              onIntentConsumed={() => setEmailLaunchIntent(null)}
              onPrefillMovement={(draft, stats) => {
                setPendingMovementDraft(draft);
                handleNavigate('movements');
                const matched = Number(stats?.matchedItemsCount || 0);
                const rows = Number(stats?.totalExtractedRows || 0);
                toast.success(
                  rows > 0
                    ? `Formulario prellenado desde correo (${matched}/${rows} producto(s) reconocidos).`
                    : 'Formulario de movimiento prellenado con datos del correo.'
                );
              }}
            />
          )
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;

      case 'settings':
        return canView('settings') 
          ? <Settings /> 
          : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
      default:
        return allowDashboard ? <Dashboard onNavigate={handleNavigate} /> : <UnauthorizedView onGoHome={goHome} canGoHome={allowDashboard} />;
    }
  };


  return (
    <div className="app-container">
      <UpdateNotifier />
      <EmailPushWatcher
        onOpenEmail={(intent) => {
          setEmailLaunchIntent(intent || { tab: 'inbox', ts: Date.now() });
          handleNavigate('email');
        }}
      />
      <Toaster position="bottom-right" toastOptions={{ duration: 3000, style: { background: 'var(--color-card)', color: 'var(--color-text)', border: '1px solid var(--color-border)' } }} />
      <Sidebar 
        currentView={currentView} 
        setCurrentView={handleNavigate}
        isCollapsed={isSidebarCollapsed && !isMobileMenuOpen}
        setIsCollapsed={setIsSidebarCollapsed}
        isMobileOpen={isMobileMenuOpen}
        closeMobileMenu={() => setIsMobileMenuOpen(false)}
        onOpenProfile={() => { setProfileModalOpen(true); setIsMobileMenuOpen(false); }}
      />
      {isMobileMenuOpen && (
        <button type="button" className="sidebar-backdrop" aria-label="Cerrar menú" onClick={() => setIsMobileMenuOpen(false)} />
      )}
      <div className="main-content">
        <div className="mobile-header" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <button type="button" className="mobile-menu-button" onClick={() => setIsMobileMenuOpen(true)} aria-label="Abrir menú">
              <Menu size={22} />
            </button>
            <span>Inventario</span>
          </div>
          <ThemeToggle />
        </div>
        <OnDemand />
        <ErrorBoundary key={currentView} onGoHome={() => handleNavigate('dashboard')}>
          <Suspense fallback={<ViewLoader />}>
            {renderView()}
          </Suspense>
        </ErrorBoundary>
        
        {/* Stitch App Page Footer with Version Pill Badge */}
        <footer className="app-page-footer">
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
            {canView('security-changelog') ? (
              <button
                onClick={() => handleNavigate('security-changelog')}
                className="version-pill-badge"
                style={{ padding: '0.25rem 0.85rem' }}
                title="Ver Historial de Cambios y Novedades"
                type="button"
              >
                <span className="version-pill-number">{APP_DISPLAY_VERSION}</span>
                <span className="version-pill-commit">
                  {APP_COMMIT_HASH && APP_COMMIT_HASH !== 'pending'
                    ? `#${APP_BUILD_NUMBER} · ${APP_COMMIT_HASH}`
                    : `#${APP_BUILD_NUMBER}`}
                </span>
              </button>
            ) : (
              <div
                className="version-pill-badge"
                style={{ padding: '0.25rem 0.85rem', cursor: 'default' }}
                aria-label={`Versión ${APP_DISPLAY_VERSION}`}
              >
                <span className="version-pill-number">{APP_DISPLAY_VERSION}</span>
                <span className="version-pill-commit">
                  {APP_COMMIT_HASH && APP_COMMIT_HASH !== 'pending'
                    ? `#${APP_BUILD_NUMBER} · ${APP_COMMIT_HASH}`
                    : `#${APP_BUILD_NUMBER}`}
                </span>
              </div>
            )}

            <span style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
              Control automático de versiones por lanzamiento
            </span>
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
            © 2026 Sistema de Inventario · Todos los derechos reservados
          </div>
        </footer>
      </div>
      {canView('summary2') && (
        <DailyCutsHistoryModal 
          isOpen={cutHistoryModalOpen} 
          onClose={closeCutHistoryModal} 
          onSelectCut={handleSelectCutFromModal} 
          activeCutId={activeDailyCutId || selectedCutForSummary?.id}
        />
      )}
      {profileModalOpen && (
        <Suspense fallback={null}>
          <MyProfileModal
            isOpen={profileModalOpen}
            onClose={() => setProfileModalOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}

function UnauthorizedView({ onGoHome, canGoHome = true }) {
  return (
    <div className="card" style={{ textAlign: 'center', padding: '3rem', margin: '2rem auto', width: '100%', maxWidth: '500px' }}>
      <ShieldAlert size={48} style={{ color: 'var(--color-danger)', margin: '0 auto 1rem' }} />
      <h2 style={{ color: 'var(--color-text)', marginBottom: '0.5rem' }}>Acceso Restringido</h2>
      <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem', marginBottom: '1.5rem' }}>
        No cuentas con permisos para acceder a esta pantalla. Contacta al Administrador si requieres autorización.
      </p>
      {canGoHome && (
        <button type="button" className="btn btn-primary" onClick={onGoHome}>
          Volver al Dashboard
        </button>
      )}
    </div>
  );
}

function App() {
  return (
    <InventoryProvider>
      <AppContent />
      <ConfirmDialogHost />
    </InventoryProvider>
  );
}

export default App;
