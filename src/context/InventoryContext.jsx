import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import versionInfo from '../config/version.json';
import { isVersionBumpCommit } from '../utils/versioning';
import { CONTRACT_INFO, applyDynamicContractRates } from '../utils/contractRates';
import { toLocalDateISO } from '../utils/formatUtils';
import { isStrictAdmin, resolveModulePermission } from '../utils/rbacUtils';
import {
  saveLocalSnapshot,
  loadLocalSnapshot,
  getOfflineQueue,
  saveOfflineQueue,
  enqueueOfflineOperation,
  removeOfflineOperation,
  clearOfflineQueue,
  retryOfflineOperation,
  isNetworkOrOfflineError,
  setOnDemandConnectivity,
  getOnDemandStatus,
  checkPageAccessibility,
  syncOfflineQueueWithServer,
  setActiveOfflineUser,
  hydrateOnDemandFromIndexedDB,
  getOtherUsersPendingSummary,
  getSyncedHistory,
  getEntitySyncState,
  updateOnDemandMeta,
  getOnDemandMeta,
  getMovementStockFactor,
  clearSensitiveOfflineSnapshots
} from '../utils/onDemandOffline';

const InventoryContext = createContext();
const ThemeContext = createContext();
const SyncStatusContext = createContext();

export const useInventory = () => useContext(InventoryContext);
export const useTheme = () => useContext(ThemeContext);
export const useSyncStatus = () => useContext(SyncStatusContext);

// Base API URL from environment variable or empty for local proxy
const API_BASE_URL = import.meta.env.VITE_API_URL || '';

export const apiFetch = async (url, options = {}) => {
  const token = localStorage.getItem('inv_token');
  const headers = { ...options.headers };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  try {
    const response = await window.fetch(url, {
      cache: options.cache || 'no-store',
      ...options,
      headers
    });
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      setOnDemandConnectivity({
        isOnline: typeof navigator !== 'undefined' ? Boolean(navigator.onLine) : true,
        isPageAccessible: false,
        lastError: `El servidor de la página no está disponible (HTTP ${response.status}).`
      });
    } else {
      setOnDemandConnectivity({
        isOnline: true,
        isPageAccessible: true,
        lastError: null
      });
    }
    if (response.status === 401 && !url.includes('/auth/login')) {
      localStorage.removeItem('inv_token');
      localStorage.removeItem('inv_current_user');
      localStorage.removeItem('inv_session_id');
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    }
    return response;
  } catch (err) {
    if (isNetworkOrOfflineError(err)) {
      setOnDemandConnectivity({
        isOnline: typeof navigator !== 'undefined' ? Boolean(navigator.onLine) : false,
        isPageAccessible: false,
        lastError: typeof navigator !== 'undefined' && !navigator.onLine
          ? 'Sin conexión a Internet en el dispositivo.'
          : 'La página web o el servidor no son accesibles en este momento.'
      });
    }
    throw err;
  }
};

const safeParseJson = async (res, fallback = {}) => {
  if (!res) return fallback;
  try {
    const text = await res.text();
    if (!text) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

const INITIAL_VERSION_LIST = [
  {
    id: versionInfo.build || 1,
    version: versionInfo.displayVersion || `v${versionInfo.version || '2.7.162'}`,
    date: toLocalDateISO(versionInfo.buildDate || versionInfo.updatedAt || new Date()),
    time: '00:00',
    author: 'Sistema',
    description: 'Versión actual del sistema',
    changes: [],
    isPlaceholder: true
  }
];

let cachedSystemChangelog = null;

const filterCleanChangelogEntries = (entries) => (
  Array.isArray(entries)
    ? entries.filter(v => v && !isVersionBumpCommit(v.description))
    : []
);

const loadSystemChangelog = async () => {
  if (cachedSystemChangelog) return cachedSystemChangelog;
  try {
    const res = await window.fetch('/changelog.json', { cache: 'no-cache' });
    if (res.ok) {
      const data = await res.json();
      const cleaned = filterCleanChangelogEntries(data);
      if (cleaned.length > 0) {
        cachedSystemChangelog = cleaned;
        saveLocalSnapshot('systemChangelog', cleaned);
        return cachedSystemChangelog;
      }
    }
  } catch {
    // Fallback a snapshot local OnDemand
  }
  const fallback = filterCleanChangelogEntries(loadLocalSnapshot('systemChangelog', INITIAL_VERSION_LIST));
  return fallback.length > 0 ? fallback : INITIAL_VERSION_LIST;
};

// Fusionador seguro de versiones oficiales y creadas dinámicamente en BD
const mergeChangelog = (dbVersions = [], baseChangelog = cachedSystemChangelog || INITIAL_VERSION_LIST) => {
  const map = new Map();
  // 1. Agregar versiones limpias del changelog oficial
  filterCleanChangelogEntries(baseChangelog).forEach(v => {
    const key = (v?.version || '').toLowerCase();
    if (key) {
      map.set(key, v);
    }
  });
  // 2. Agregar o sobreescribir versiones provenientes de la base de datos
  filterCleanChangelogEntries(dbVersions).forEach(v => {
    const key = (v?.version || '').toLowerCase();
    if (key) {
      if (v.isPlaceholder && map.has(key)) return;
      map.set(key, { ...map.get(key), ...v });
    }
  });
  return Array.from(map.values());
};

export const InventoryProvider = ({ children }) => {
  const [currentUser, setCurrentUser] = useState(() => {
    try {
      const saved = localStorage.getItem('inv_current_user');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const hasInitialSession = Boolean(currentUser && localStorage.getItem('inv_token'));

  // Hidratación inicial inmediata desde instantáneas locales OnDemand solo si existe sesión activa
  const [products, setProducts] = useState(() => (hasInitialSession ? loadLocalSnapshot('products', []) : []));
  const [movements, setMovements] = useState(() => (hasInitialSession ? loadLocalSnapshot('movements', []) : []));
  const [categories, setCategories] = useState(() => (hasInitialSession ? loadLocalSnapshot('categories', []) : []));
  const [documentTypes, setDocumentTypes] = useState(() => (hasInitialSession ? loadLocalSnapshot('documentTypes', []) : []));
  const [users, setUsers] = useState(() => (hasInitialSession ? loadLocalSnapshot('users', []) : []));
  const [roles, setRoles] = useState(() => (hasInitialSession ? loadLocalSnapshot('roles', []) : []));
  const [systemLogs, setSystemLogs] = useState([]);
  const [recentFailedLogins, setRecentFailedLogins] = useState([]);
  const [activeSessions, setActiveSessions] = useState([]);
  const [notifications, setNotifications] = useState(() => (hasInitialSession ? loadLocalSnapshot('notifications', []) : []));
  const currentUserId = currentUser?.id;
  const currentUsername = currentUser?.username;
  const [sessionId, setSessionId] = useState(() => {
    return localStorage.getItem('inv_session_id') || null;
  });
  const [settings, setSettings] = useState(() => (
    hasInitialSession
      ? loadLocalSnapshot('settings', { name: 'Inventario Pro', logo: null })
      : { name: 'Inventario Pro', logo: null }
  ));
  const [categoryUnits, setCategoryUnits] = useState(() => (hasInitialSession ? loadLocalSnapshot('categoryUnits', {}) : {}));
  const [versions, setVersions] = useState(INITIAL_VERSION_LIST);
  const [dailyCuts, setDailyCuts] = useState(() => (hasInitialSession ? loadLocalSnapshot('dailyCuts', []) : []));
  const [insuranceCuts, setInsuranceCuts] = useState(() => (hasInitialSession ? loadLocalSnapshot('insuranceCuts', []) : []));
  const [cutHistoryModalOpen, setCutHistoryModalOpen] = useState(false);
  const openCutHistoryModal = useCallback(() => setCutHistoryModalOpen(true), []);
  const closeCutHistoryModal = useCallback(() => setCutHistoryModalOpen(false), []);
  const [selectedCutForSummary, setSelectedCutForSummary] = useState(null);
  const [activeDailyCutId, setActiveDailyCutId] = useState(null);
  const [contractRates, setContractRates] = useState(() => {
    const savedRates = hasInitialSession ? loadLocalSnapshot('contractRates', CONTRACT_INFO) : CONTRACT_INFO;
    const applied = applyDynamicContractRates(savedRates);
    return { ...applied };
  });
  const [sipeContractStatus, setSipeContractStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [theme, setThemeState] = useState(() => localStorage.getItem('inv_theme') || 'light');

  // Referencias mutables sincronizadas para que los fetchers tengan identidad estable (useCallback([])) sin bucles de render
  const productsRef = useRef(products);
  const movementsRef = useRef(movements);
  const dailyCutsRef = useRef(dailyCuts);
  const insuranceCutsRef = useRef(insuranceCuts);
  const sessionIdRef = useRef(sessionId);
  const hasServerHydratedRef = useRef(false);
  const hadSkippedPendingDeltaRef = useRef(false);

  useEffect(() => {
    productsRef.current = products;
  }, [products]);

  useEffect(() => {
    movementsRef.current = movements;
  }, [movements]);

  useEffect(() => {
    dailyCutsRef.current = dailyCuts;
  }, [dailyCuts]);

  useEffect(() => {
    insuranceCutsRef.current = insuranceCuts;
  }, [insuranceCuts]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  // Estados reactivos de OnDemand (Offline + Sincronización diferida + Incremental)
  const [onDemandStatus, setOnDemandStatus] = useState(() => getOnDemandStatus());
  const [offlineQueue, setOfflineQueue] = useState(() => getOfflineQueue());
  const [syncedHistory, setSyncedHistory] = useState(() => getSyncedHistory());
  const [otherUsersPending, setOtherUsersPending] = useState(() => getOtherUsersPendingSummary());
  const [lastServerSyncAt, setLastServerSyncAt] = useState(() => getOnDemandMeta().lastServerSyncAt || null);
  const syncCursorRef = useRef(getOnDemandMeta().syncCursor || null);

  // Hidratación inicial asíncrona desde IndexedDB para grandes volúmenes de datos
  useEffect(() => {
    if (!currentUserId) return undefined;
    hydrateOnDemandFromIndexedDB(currentUserId);
    const handleIdbHydrated = () => {
      if (hasServerHydratedRef.current) {
        setOfflineQueue(getOfflineQueue(currentUserId));
        setSyncedHistory(getSyncedHistory(currentUserId));
        setOtherUsersPending(getOtherUsersPendingSummary(currentUserId));
        return;
      }
      const idbProducts = loadLocalSnapshot('products', []);
      const idbMovements = loadLocalSnapshot('movements', []);
      const idbDailyCuts = loadLocalSnapshot('dailyCuts', []);
      const idbInsuranceCuts = loadLocalSnapshot('insuranceCuts', []);
      setProducts(prev => (idbProducts.length > prev.length ? idbProducts : prev));
      setMovements(prev => (idbMovements.length > prev.length ? idbMovements : prev));
      setDailyCuts(prev => (idbDailyCuts.length > prev.length ? idbDailyCuts : prev));
      setInsuranceCuts(prev => (idbInsuranceCuts.length > prev.length ? idbInsuranceCuts : prev));
      setOfflineQueue(getOfflineQueue(currentUserId));
      setSyncedHistory(getSyncedHistory(currentUserId));
      setOtherUsersPending(getOtherUsersPendingSummary(currentUserId));
    };
    window.addEventListener('ondemand:idb-hydrated', handleIdbHydrated);
    return () => window.removeEventListener('ondemand:idb-hydrated', handleIdbHydrated);
  }, [currentUserId]);

  // Enlazar cola OnDemand aislada por cuenta de usuario activa
  useEffect(() => {
    if (currentUser?.id !== undefined && currentUser?.id !== null) {
      setActiveOfflineUser(currentUser);
      setOfflineQueue(getOfflineQueue(currentUser.id));
      setSyncedHistory(getSyncedHistory(currentUser.id));
      setOtherUsersPending(getOtherUsersPendingSummary(currentUser.id));
    }
  }, [currentUser]);

  // Persistir instantáneas locales cada vez que cambian las colecciones principales con sesión activa (incluyendo listas vacías tras hidratación)
  useEffect(() => { if (currentUserId && (products.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('products', products); }, [currentUserId, products]);
  useEffect(() => { if (currentUserId && (movements.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('movements', movements); }, [currentUserId, movements]);
  useEffect(() => { if (currentUserId && (categories.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('categories', categories); }, [currentUserId, categories]);
  useEffect(() => { if (currentUserId && (documentTypes.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('documentTypes', documentTypes); }, [currentUserId, documentTypes]);
  useEffect(() => { if (currentUserId && (users.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('users', users); }, [currentUserId, users]);
  useEffect(() => { if (currentUserId && (roles.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('roles', roles); }, [currentUserId, roles]);
  useEffect(() => { if (currentUserId && (dailyCuts.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('dailyCuts', dailyCuts); }, [currentUserId, dailyCuts]);
  useEffect(() => { if (currentUserId && (insuranceCuts.length > 0 || hasServerHydratedRef.current)) saveLocalSnapshot('insuranceCuts', insuranceCuts); }, [currentUserId, insuranceCuts]);
  useEffect(() => { if (currentUserId && settings?.name) saveLocalSnapshot('settings', settings); }, [currentUserId, settings]);
  useEffect(() => {
    if (currentUserId && categoryUnits && Object.keys(categoryUnits).length > 0) {
      saveLocalSnapshot('categoryUnits', categoryUnits);
    }
  }, [currentUserId, categoryUnits]);

  const fetchContractRates = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/contract-rates`);
      if (res.ok) {
        const data = await res.json();
        if (data && !data.error) {
          const updated = applyDynamicContractRates(data);
          setContractRates({ ...updated });
          saveLocalSnapshot('contractRates', updated);
          return updated;
        }
      }
    } catch {
      // Fallback silencioso a las tarifas locales en memoria
    }
    return CONTRACT_INFO;
  }, []);

  const checkSipeContract = async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/billing/contract-status`);
      if (res.ok) {
        const data = await res.json();
        setSipeContractStatus(data);
        return data;
      }
    } catch {
      // Ignorar si el endpoint no está disponible aún
    }
    return null;
  };


  const setTheme = useCallback((newTheme) => {
    setThemeState(newTheme);
    localStorage.setItem('inv_theme', newTheme);
    document.documentElement.setAttribute('data-theme', newTheme);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const clearSensitiveSessionState = useCallback(async (offlineOptions = { loggedOut: true }) => {
    hasServerHydratedRef.current = false;
    hadSkippedPendingDeltaRef.current = false;
    syncCursorRef.current = null;
    productsRef.current = [];
    movementsRef.current = [];
    dailyCutsRef.current = [];
    insuranceCutsRef.current = [];
    sessionIdRef.current = null;

    setProducts([]);
    setMovements([]);
    setCategories([]);
    setDocumentTypes([]);
    setCategoryUnits({});
    setSettings({ name: 'Inventario Pro', logo: null });
    setUsers([]);
    setRoles([]);
    setDailyCuts([]);
    setInsuranceCuts([]);
    setNotifications([]);
    setSystemLogs([]);
    setRecentFailedLogins([]);
    setActiveSessions([]);
    setSelectedCutForSummary(null);
    setActiveDailyCutId(null);
    setCutHistoryModalOpen(false);
    setSipeContractStatus(null);
    setLastServerSyncAt(null);
    setOfflineQueue([]);
    setSyncedHistory([]);
    setCurrentUser(null);
    setSessionId(null);

    setActiveOfflineUser(null, offlineOptions);
    await clearSensitiveOfflineSnapshots();
  }, []);

  // Listener para deslogueo reactivo (401) sin recarga forzada y sin borrar la cola del usuario
  useEffect(() => {
    const handleUnauthorized = () => {
      void clearSensitiveSessionState({ loggedOut: true, sessionExpired: true });
      setLoading(false);
    };
    window.addEventListener('auth:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('auth:unauthorized', handleUnauthorized);
  }, [clearSensitiveSessionState]);

  // Listeners para estado de conectividad y cola de operaciones de OnDemand
  useEffect(() => {
    const handleStatusChange = (e) => {
      if (e?.detail) setOnDemandStatus(e.detail);
    };
    const handleQueueChange = (e) => {
      if (e?.detail?.queue) {
        setOfflineQueue(e.detail.queue);
        setOtherUsersPending(getOtherUsersPendingSummary(currentUser?.id));
      }
    };
    const handleSyncedHistoryChange = (e) => {
      if (e?.detail?.history) {
        setSyncedHistory(e.detail.history);
      }
    };
    const handleBrowserOnline = () => {
      setOnDemandConnectivity({ isOnline: true });
      checkPageAccessibility(API_BASE_URL);
    };
    const handleBrowserOffline = () => {
      setOnDemandConnectivity({
        isOnline: false,
        isPageAccessible: false,
        lastError: 'Sin conexión a Internet en el dispositivo.'
      });
    };

    window.addEventListener('ondemand:status-change', handleStatusChange);
    window.addEventListener('ondemand:queue-change', handleQueueChange);
    window.addEventListener('ondemand:synced-history-change', handleSyncedHistoryChange);
    window.addEventListener('online', handleBrowserOnline);
    window.addEventListener('offline', handleBrowserOffline);

    // Chequeo inicial y monitoreo periódico de accesibilidad de la página
    checkPageAccessibility(API_BASE_URL);
    const healthTimer = setInterval(() => {
      checkPageAccessibility(API_BASE_URL);
    }, 25000);

    return () => {
      window.removeEventListener('ondemand:status-change', handleStatusChange);
      window.removeEventListener('ondemand:queue-change', handleQueueChange);
      window.removeEventListener('ondemand:synced-history-change', handleSyncedHistoryChange);
      window.removeEventListener('online', handleBrowserOnline);
      window.removeEventListener('offline', handleBrowserOffline);
      clearInterval(healthTimer);
    };
  }, [currentUser?.id]);

  const fetchJsonOrNull = useCallback((url) =>
    apiFetch(url)
      .then(res => (res && res.ok ? res.json() : null))
      .catch(() => null), []);

  // Carga diferida del historial completo de versiones sin bloquear el bundle inicial
  useEffect(() => {
    let active = true;
    loadSystemChangelog().then(loaded => {
      if (active) {
        setVersions(prev => mergeChangelog(prev, loaded));
      }
    });
    return () => { active = false; };
  }, []);

  const hydrateFromBootstrapData = useCallback((bootData) => {
    if (!bootData) return;
    hasServerHydratedRef.current = true;
    const cursor = bootData.syncCursor || new Date().toISOString();
    syncCursorRef.current = cursor;
    setLastServerSyncAt(cursor);
    updateOnDemandMeta({ syncCursor: cursor, lastServerSyncAt: cursor });

    if (Array.isArray(bootData.products)) setProducts(bootData.products);
    if (Array.isArray(bootData.movements)) setMovements(bootData.movements);
    if (Array.isArray(bootData.users)) {
      setUsers(bootData.users);
      setCurrentUser(prev => {
        if (!prev?.id) return prev;
        const freshSelf = bootData.users.find(u => Number(u.id) === Number(prev.id));
        if (freshSelf && freshSelf.permissions !== undefined) {
          const nextEmail = freshSelf.email !== undefined ? (freshSelf.email || null) : (prev.email || null);
          const hasChanged =
            prev.username !== freshSelf.username ||
            (prev.email || null) !== nextEmail ||
            prev.role !== freshSelf.role ||
            prev.role_id !== freshSelf.role_id ||
            prev.roleName !== freshSelf.roleName ||
            JSON.stringify(prev.permissions) !== JSON.stringify(freshSelf.permissions);

          if (hasChanged) {
            const updatedSelf = {
              ...prev,
              username: freshSelf.username || prev.username,
              email: nextEmail,
              permissions: freshSelf.permissions,
              role: freshSelf.role,
              role_id: freshSelf.role_id,
              roleName: freshSelf.roleName
            };
            try {
              localStorage.setItem('inv_current_user', JSON.stringify(updatedSelf));
            } catch {
              // noop
            }
            return updatedSelf;
          }
        }
        return prev;
      });
    }
    if (Array.isArray(bootData.roles)) setRoles(bootData.roles);
    if (Array.isArray(bootData.notifications)) {
      setNotifications(bootData.notifications);
      saveLocalSnapshot('notifications', bootData.notifications);
    }
    if (Array.isArray(bootData.dailyCuts)) setDailyCuts(bootData.dailyCuts);
    if (Array.isArray(bootData.insuranceCuts)) {
      insuranceCutsRef.current = bootData.insuranceCuts;
      setInsuranceCuts(bootData.insuranceCuts);
    }
    if (bootData.config && !bootData.config.error) {
      if (Array.isArray(bootData.config.categories)) {
        setCategories(bootData.config.categories.map(c => c.name));
        const units = {};
        bootData.config.categories.forEach(c => {
          units[c.name] = c.unit_type;
        });
        setCategoryUnits(units);
      }
      if (Array.isArray(bootData.config.docTypes)) {
        setDocumentTypes(bootData.config.docTypes.map(d => d.name));
      }
    }
    if (bootData.settings && !bootData.settings.error && bootData.settings.name) {
      setSettings(bootData.settings);
    }
    if (bootData.contractRates && !bootData.contractRates.error) {
      const updated = applyDynamicContractRates(bootData.contractRates);
      setContractRates({ ...updated });
      saveLocalSnapshot('contractRates', updated);
    }
    if (Array.isArray(bootData.versions)) {
      loadSystemChangelog().then(base => setVersions(mergeChangelog(bootData.versions, base)));
    }
    if (Array.isArray(bootData.recentFailedLogins)) {
      setRecentFailedLogins(bootData.recentFailedLogins);
    }
  }, []);

  const refreshData = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    try {
      const bootData = await fetchJsonOrNull(`${API_BASE_URL}/api/bootstrap`);
      if (bootData && bootData.success) {
        hydrateFromBootstrapData(bootData);
        return;
      }

      fetchContractRates();
      const [prodRes, movRes, userRes, configRes, settingsRes, versionsRes, rolesRes, notifRes, cutsRes] = await Promise.all([
        fetchJsonOrNull(`${API_BASE_URL}/api/products`),
        fetchJsonOrNull(`${API_BASE_URL}/api/movements`),
        fetchJsonOrNull(`${API_BASE_URL}/api/users`),
        fetchJsonOrNull(`${API_BASE_URL}/api/config`),
        fetchJsonOrNull(`${API_BASE_URL}/api/settings`),
        fetchJsonOrNull(`${API_BASE_URL}/api/versions`),
        fetchJsonOrNull(`${API_BASE_URL}/api/roles`),
        fetchJsonOrNull(`${API_BASE_URL}/api/notifications`),
        fetchJsonOrNull(`${API_BASE_URL}/api/daily-cuts`)
      ]);

      hydrateFromBootstrapData({
        products: prodRes,
        movements: movRes,
        users: userRes,
        config: configRes,
        settings: settingsRes,
        versions: versionsRes,
        roles: rolesRes,
        notifications: notifRes,
        dailyCuts: cutsRes
      });
    } catch (error) {
      console.error('Error refreshing data:', error);
    }
  }, [fetchJsonOrNull, hydrateFromBootstrapData, fetchContractRates]);

  /**
   * Sincronización incremental desde el servidor (/api/sync/changes?since=...)
   * Obtiene solo los deltas modificados o eliminados sin pisar entidades pendientes en cola local.
   */
  const fetchIncrementalChanges = useCallback(async (options = {}) => {
    if (!currentUserId) return null;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return null;
    const status = getOnDemandStatus();
    if (status.isSyncing) return null;

    try {
      const sinceParam = encodeURIComponent(syncCursorRef.current || '');
      const res = await apiFetch(`${API_BASE_URL}/api/sync/changes?since=${sinceParam}`);
      if (!res.ok) return null;

      const data = await res.json();
      if (data?.requiresFullBootstrap) {
        await refreshData();
        return data;
      }

      if (data?.hasChanges) {
        const nextCursor = data.syncCursor || new Date().toISOString();
        syncCursorRef.current = nextCursor;
        setLastServerSyncAt(nextCursor);
        updateOnDemandMeta({ syncCursor: nextCursor, lastServerSyncAt: nextCursor });

        const pendingEntityIds = new Set(
          getOfflineQueue(currentUserId)
            .map(i => (i.entityId !== null && i.entityId !== undefined ? String(i.entityId) : null))
            .filter(Boolean)
        );

        const mergeCollectionById = (prevList, incomingItems = [], deletedIds = []) => {
          const deletedSet = new Set((deletedIds || []).map(id => String(id)));
          const incomingMap = new Map();
          (incomingItems || []).forEach(item => {
            if (item && item.id !== undefined) {
              if (pendingEntityIds.has(String(item.id))) {
                hadSkippedPendingDeltaRef.current = true;
              } else {
                incomingMap.set(String(item.id), item);
              }
            }
          });
          const updated = prevList
            .filter(item => {
              const strId = String(item.id);
              if (deletedSet.has(strId) && pendingEntityIds.has(strId)) {
                hadSkippedPendingDeltaRef.current = true;
                return true;
              }
              return !deletedSet.has(strId);
            })
            .map(item => {
              const strId = String(item.id);
              if (incomingMap.has(strId)) {
                const fresh = incomingMap.get(strId);
                incomingMap.delete(strId);
                return { ...item, ...fresh, offlinePending: false };
              }
              return item;
            });
          const newItems = Array.from(incomingMap.values());
          return newItems.length > 0 ? [...newItems, ...updated] : updated;
        };

        const hasDelta = (changesArr, deletionsArr) =>
          (Array.isArray(changesArr) && changesArr.length > 0) ||
          (Array.isArray(deletionsArr) && deletionsArr.length > 0);

        if (hasDelta(data.changes?.products, data.deletions?.products)) {
          setProducts(prev => mergeCollectionById(prev, data.changes?.products, data.deletions?.products));
        }
        if (hasDelta(data.changes?.movements, data.deletions?.movements)) {
          setMovements(prev => mergeCollectionById(prev, data.changes?.movements, data.deletions?.movements));
        }
        if (hasDelta(data.changes?.dailyCuts, data.deletions?.dailyCuts)) {
          setDailyCuts(prev => mergeCollectionById(prev, data.changes?.dailyCuts, data.deletions?.dailyCuts));
        }
        if (hasDelta(data.changes?.insuranceCuts, data.deletions?.insuranceCuts)) {
          setInsuranceCuts(prev => {
            const base = Array.isArray(prev) && prev.length > 0 ? prev : loadLocalSnapshot('insuranceCuts', []);
            const next = mergeCollectionById(base, data.changes?.insuranceCuts, data.deletions?.insuranceCuts);
            insuranceCutsRef.current = next;
            saveLocalSnapshot('insuranceCuts', next);
            return next;
          });
        }
        if (hasDelta(data.changes?.notifications, null)) {
          setNotifications(prev => mergeCollectionById(prev, data.changes?.notifications, []));
        }
        if (data.changes?.contractRates && !data.changes.contractRates.error) {
          const updatedRates = applyDynamicContractRates(data.changes.contractRates);
          setContractRates({ ...updatedRates });
          saveLocalSnapshot('contractRates', updatedRates);
        }
      } else {
        if (data?.syncCursor) {
          syncCursorRef.current = data.syncCursor;
          updateOnDemandMeta({ syncCursor: data.syncCursor });
        }
        if (options?.forceSyncTimestamp === true) {
          const ts = data?.syncCursor || new Date().toISOString();
          updateOnDemandMeta({ lastServerSyncAt: ts });
          setLastServerSyncAt(ts);
        } else {
          setLastServerSyncAt(prev => prev || (data?.syncCursor || new Date().toISOString()));
        }
      }
      return data;
    } catch {
      return null;
    }
  }, [currentUserId, refreshData]);

  // Polling incremental periódico (cada 20s en pestaña visible) y al recuperar el foco
  useEffect(() => {
    if (!currentUser?.id) return;

    const handleVisibilityOrFocus = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        fetchIncrementalChanges();
      }
    };

    const pollInterval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        fetchIncrementalChanges();
      }
    }, 20000);

    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      clearInterval(pollInterval);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [currentUser?.id, fetchIncrementalChanges]);

  // Initial Fetch (con respaldo instantáneo OnDemand si no hay internet)
  useEffect(() => {
    const fetchData = async () => {
      const token = localStorage.getItem('inv_token');
      if (!token) {
        setLoading(false);
        return;
      }

      // Si el navegador reporta estar sin internet y ya tenemos caché local, no bloquear la interfaz
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setOnDemandConnectivity({
          isOnline: false,
          isPageAccessible: false,
          lastError: 'Sin conexión a Internet. Operando con datos locales OnDemand.'
        });
        setLoading(false);
        return;
      }

      // Fail-safe: Force stop loading after 6 seconds (o instantáneo si ya hay snapshot local)
      const hasCachedProducts = loadLocalSnapshot('products', []).length > 0;
      if (hasCachedProducts) {
        setLoading(false);
      }
      const timeoutId = setTimeout(() => {
        setLoading(false);
      }, 6000);

      try {
        if (!hasCachedProducts) setLoading(true);
        const bootData = await fetchJsonOrNull(`${API_BASE_URL}/api/bootstrap`);
        if (bootData && bootData.success) {
          clearTimeout(timeoutId);
          hydrateFromBootstrapData(bootData);
          return;
        }

        // Fallback a endpoints individuales si /api/bootstrap no está disponible
        fetchContractRates();
        const [prodRes, movRes, userRes, configRes, settingsRes, versionsRes, rolesRes, notifRes, cutsRes] = await Promise.all([
          fetchJsonOrNull(`${API_BASE_URL}/api/products`),
          fetchJsonOrNull(`${API_BASE_URL}/api/movements`),
          fetchJsonOrNull(`${API_BASE_URL}/api/users`),
          fetchJsonOrNull(`${API_BASE_URL}/api/config`),
          fetchJsonOrNull(`${API_BASE_URL}/api/settings`),
          fetchJsonOrNull(`${API_BASE_URL}/api/versions`),
          fetchJsonOrNull(`${API_BASE_URL}/api/roles`),
          fetchJsonOrNull(`${API_BASE_URL}/api/notifications`),
          fetchJsonOrNull(`${API_BASE_URL}/api/daily-cuts`)
        ]);
        
        clearTimeout(timeoutId);

        hydrateFromBootstrapData({
          products: prodRes,
          movements: movRes,
          users: userRes,
          config: configRes,
          settings: settingsRes,
          versions: versionsRes,
          roles: rolesRes,
          notifications: notifRes,
          dailyCuts: cutsRes
        });
      } catch (error) {
        console.error('Error fetching data:', error);
      } finally {
        setLoading(false);
        clearTimeout(timeoutId);
      }
    };

    fetchData();
  }, [hydrateFromBootstrapData]);

  // Heartbeat for active session tracking (every 20 seconds)
  useEffect(() => {
    if (!currentUser?.id) return;

    const sendHeartbeat = async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      try {
        const storedSessionId = sessionId || localStorage.getItem('inv_session_id');
        const res = await apiFetch(`${API_BASE_URL}/api/active-sessions/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: storedSessionId,
            userId: currentUser.id,
            username: currentUser.username,
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : ''
          })
        });
        const data = await res.json();
        if (data.sessionId && data.sessionId !== sessionId) {
          setSessionId(data.sessionId);
          localStorage.setItem('inv_session_id', data.sessionId);
        }
      } catch {}
    };

    sendHeartbeat();
    const interval = setInterval(sendHeartbeat, 20000); // Every 20 seconds
    return () => clearInterval(interval);
  }, [currentUser?.id, currentUser?.username, sessionId]);

  const fetchProducts = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/products`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          productsRef.current = data;
          setProducts(data);
        }
        return data;
      }
    } catch (e) {
      console.error('Error fetching products:', e);
    }
    return productsRef.current;
  }, []);

  const fetchMovements = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/movements`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          movementsRef.current = data;
          setMovements(data);
        }
        return data;
      }
    } catch (e) {
      console.error('Error fetching movements:', e);
    }
    return movementsRef.current;
  }, []);

  // Funciones públicas de sincronización y gestión de cola OnDemand
  const syncOnDemandNow = useCallback(async (onProgress) => {
    const result = await syncOfflineQueueWithServer({
      apiFetch,
      apiBaseUrl: API_BASE_URL,
      currentUser,
      onProgress
    });
    const currentQueueAfter = getOfflineQueue(currentUserId);
    const hadConflicts =
      Number(result.failedCount || 0) > 0 ||
      currentQueueAfter.some((item) => item.status === 'conflict');
    const queueDrainedAfterSkip =
      hadSkippedPendingDeltaRef.current && currentQueueAfter.length === 0;

    if (result.syncedCount > 0 || hadConflicts || queueDrainedAfterSkip) {
      if (result.syncedCount > 0 && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('ondemand:sync-complete', { detail: result }));
      }
      if (queueDrainedAfterSkip || result.remaining === 0) {
        hadSkippedPendingDeltaRef.current = false;
      }
      if (!result.offline && !result.waitingAuth) {
        await refreshData();
      }
    } else if (!result.offline && !result.waitingAuth) {
      await fetchIncrementalChanges({ forceSyncTimestamp: true });
    }
    return result;
  }, [currentUser, currentUserId, refreshData, fetchIncrementalChanges]);

  const checkOnDemandConnection = useCallback(async ({ autoSync = true } = {}) => {
    const status = await checkPageAccessibility(API_BASE_URL);
    if (autoSync && status.isOnline && status.isPageAccessible) {
      if (getOfflineQueue(currentUserId).length > 0) {
        await syncOnDemandNow();
      } else {
        await fetchIncrementalChanges({ forceSyncTimestamp: true });
      }
    }
    return status;
  }, [currentUserId, syncOnDemandNow, fetchIncrementalChanges]);

  const removeOfflineQueueItem = useCallback((opId) => {
    const nextQueue = removeOfflineOperation(opId, currentUserId);
    const status = getOnDemandStatus();
    if (
      (typeof navigator === 'undefined' || navigator.onLine) &&
      status.isOnline &&
      status.isPageAccessible
    ) {
      hadSkippedPendingDeltaRef.current = false;
      void refreshData();
    }
    return nextQueue;
  }, [currentUserId, refreshData]);

  const retryOfflineQueueItem = useCallback(async (opId, options = {}) => {
    const updated = retryOfflineOperation(opId, { ...options, userId: currentUserId });
    if (updated && getOnDemandStatus().isOnline && getOnDemandStatus().isPageAccessible) {
      await syncOnDemandNow();
    }
    return updated;
  }, [currentUserId, syncOnDemandNow]);

  const clearAllOfflineQueue = useCallback(() => {
    clearOfflineQueue(currentUserId);
    const status = getOnDemandStatus();
    if (
      (typeof navigator === 'undefined' || navigator.onLine) &&
      status.isOnline &&
      status.isPageAccessible
    ) {
      hadSkippedPendingDeltaRef.current = false;
      void refreshData();
    }
  }, [currentUserId, refreshData]);

  const importOfflineQueueItems = useCallback((items = []) => {
    const existing = getOfflineQueue(currentUserId);
    const existingIds = new Set(existing.map(i => i.id));
    let importedCount = 0;
    const merged = [...existing];
    items.forEach(item => {
      if (item && item.endpoint && item.method) {
        const genId = item.id && !existingIds.has(item.id) ? item.id : crypto.randomUUID();
        const cleanItem = {
          ...item,
          id: genId,
          idempotencyKey: item.idempotencyKey || genId,
          userId: currentUserId ? String(currentUserId) : (item.userId || 'default'),
          username: currentUsername || item.username || 'Sistema',
          status: 'pending',
          error: null
        };
        merged.push(cleanItem);
        importedCount++;
      }
    });
    saveOfflineQueue(merged, currentUserId);
    return importedCount;
  }, [currentUserId, currentUsername]);

  // Guardia de seguridad para acciones sensibles que requieren servidor en vivo
  const ensureOnlineForSensitiveAction = useCallback((actionLabel) => {
    const status = getOnDemandStatus();
    if (
      (typeof navigator !== 'undefined' && !navigator.onLine) ||
      !status.isOnline ||
      !status.isPageAccessible
    ) {
      return {
        allowed: false,
        message: `La acción "${actionLabel}" requiere conexión activa con el servidor para validarse con el estado actual.`
      };
    }
    return { allowed: true };
  }, []);

  // Auto-sincronización al regresar el internet y estar accesible la página web (con respeto a backoff ante errores 5xx/429)
  useEffect(() => {
    const pendingItems = offlineQueue.filter(i => (i.status === 'pending' || i.status === 'syncing') && (i.attempts || 0) < 5);
    if (
      currentUser?.id &&
      onDemandStatus.isOnline &&
      onDemandStatus.isPageAccessible &&
      !onDemandStatus.isSyncing &&
      !onDemandStatus.waitingAuth &&
      pendingItems.length > 0
    ) {
      const now = Date.now();
      const earliestRetryAt = pendingItems.reduce((minTs, item) => {
        const ts = Number(item.nextRetryAt || 0);
        return ts > now ? Math.min(minTs, ts) : minTs;
      }, Infinity);
      const delayMs = Number.isFinite(earliestRetryAt)
        ? Math.max(1200, earliestRetryAt - now)
        : 1200;
      const timer = setTimeout(() => {
        syncOnDemandNow();
      }, delayMs);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [currentUser?.id, onDemandStatus.isOnline, onDemandStatus.isPageAccessible, onDemandStatus.isSyncing, onDemandStatus.waitingAuth, offlineQueue, syncOnDemandNow]);

  // Sync current user and session ID to local storage
  useEffect(() => {
    if (currentUser) {
      localStorage.setItem('inv_current_user', JSON.stringify(currentUser));
    } else {
      localStorage.removeItem('inv_current_user');
    }
  }, [currentUser]);

  useEffect(() => {
    if (sessionId) {
      localStorage.setItem('inv_session_id', sessionId);
    } else {
      localStorage.removeItem('inv_session_id');
    }
  }, [sessionId]);

  // Helper estricto alineado con backend (req.user.role === 'admin')
  const isUserAdmin = useCallback((user) => isStrictAdmin(user), []);

  // Permissions helper: Granular RBAC 100% congruente con server/middleware/auth.js
  const hasPermission = useCallback((module, action = 'view') => {
    if (!currentUser) return false;

    // 1. Evaluar primero si es administrador estricto (idéntico a requirePermission en backend)
    if (isStrictAdmin(currentUser)) return true;

    // 2. Matriz de permisos efectiva del usuario (si está poblada)
    if (
      currentUser.permissions &&
      typeof currentUser.permissions === 'object' &&
      Object.keys(currentUser.permissions).length > 0
    ) {
      return resolveModulePermission(currentUser.permissions, module, action);
    }

    // 3. Fallback: Permisos configurados en el Rol asignado al usuario
    if (roles && roles.length > 0) {
      const userRole = roles.find(r =>
        (currentUser.role_id && r.id === currentUser.role_id) ||
        (r.name && (
          r.name.toLowerCase() === String(currentUser.role || '').toLowerCase() ||
          r.name.toLowerCase() === String(currentUser.roleName || '').toLowerCase()
        ))
      );

      if (userRole && userRole.permissions && typeof userRole.permissions === 'object') {
        return resolveModulePermission(userRole.permissions, module, action);
      }
    }

    return false;
  }, [currentUser, roles]);

  const canView = useCallback((module) => hasPermission(module, 'view'), [hasPermission]);
  const canCreate = useCallback((module) => hasPermission(module, 'create'), [hasPermission]);
  const canEdit = useCallback((module) => hasPermission(module, 'edit'), [hasPermission]);
  const canDelete = useCallback((module) => hasPermission(module, 'delete'), [hasPermission]);
  const canExport = useCallback((module) => hasPermission(module, 'export'), [hasPermission]);

  const logAuditEvent = async (action, module, details) => {
    try {
      await apiFetch(`${API_BASE_URL}/api/system-logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: currentUser?.id,
          username: currentUser?.username || 'Sistema',
          action,
          module,
          details
        })
      });
    } catch (e) {
      console.error('Error logging audit event:', e);
    }
  };

  const addProduct = async (product) => {
    const newProduct = { ...product, id: product.id || crypto.randomUUID() };
    const queueOfflineProduct = () => {
      setProducts(prev => [newProduct, ...prev]);
      enqueueOfflineOperation({
        type: 'CREATE_PRODUCT',
        module: 'products',
        label: `Nuevo producto: ${newProduct.sku || ''} - ${newProduct.description || ''}`,
        method: 'POST',
        endpoint: '/api/products',
        body: newProduct,
        entityId: newProduct.id,
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return {
        success: true,
        offlineQueued: true,
        product: newProduct,
        message: 'Guardado localmente (OnDemand). Se compartirá con la página al regresar el internet.'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineProduct();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newProduct)
      });
      if (res.ok) {
        setProducts(prev => [newProduct, ...prev]);
        return { success: true, product: newProduct };
      }
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineProduct();
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'Error al crear el producto.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineProduct();
      }
      console.error('Error adding product:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const updateProduct = async (id, updatedProduct) => {
    const existingProd = products.find(p => String(p.id) === String(id));
    const baseVersion = existingProd
      ? {
          updatedAt: existingProd.updated_at || existingProd.updatedAt || null,
          sku: existingProd.sku,
          price: existingProd.price
        }
      : null;

    const queueOfflineUpdate = () => {
      setProducts(prev => prev.map(p => p.id === id ? { ...p, ...updatedProduct } : p));
      enqueueOfflineOperation({
        type: 'UPDATE_PRODUCT',
        module: 'products',
        label: `Editar producto: ${updatedProduct.sku || existingProd?.sku || id}`,
        method: 'PUT',
        endpoint: `/api/products/${id}`,
        body: updatedProduct,
        entityId: id,
        userId: currentUser?.id,
        username: currentUser?.username,
        baseVersion
      });
      return {
        success: true,
        offlineQueued: true,
        message: 'Cambio guardado localmente (OnDemand). Se sincronizará al regresar el internet.'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineUpdate();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/products/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updatedProduct)
      });
      if (res.ok) {
        setProducts(prev => prev.map(p => p.id === id ? { ...p, ...updatedProduct } : p));
        return { success: true };
      }
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineUpdate();
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'Error al actualizar el producto.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineUpdate();
      }
      console.error('Error updating product:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const deleteProduct = async (id) => {
    const targetProd = products.find(p => p.id === id);
    const queueOfflineDelete = () => {
      setProducts(prev => prev.filter(p => p.id !== id));
      enqueueOfflineOperation({
        type: 'DELETE_PRODUCT',
        module: 'products',
        label: `Eliminar producto: ${targetProd?.sku || id}`,
        method: 'DELETE',
        endpoint: `/api/products/${id}`,
        entityId: id,
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return {
        success: true,
        offlineQueued: true,
        message: 'Eliminación registrada localmente (OnDemand).'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineDelete();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/products/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setProducts(prev => prev.filter(p => p.id !== id));
        return { success: true };
      }
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineDelete();
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo eliminar el producto.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineDelete();
      }
      console.error('Error deleting product:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const bulkSyncProducts = async (items, createIfNotExists = true) => {
    const guard = ensureOnlineForSensitiveAction('importar precios masivamente desde Excel');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/products/bulk-sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items,
          createIfNotExists,
          auditUser: currentUser?.username || 'admin'
        })
      });
      const data = await safeParseJson(res);
      if (res.ok && data.success) {
        await refreshData();
        return { success: true, ...data };
      }
      return { success: false, message: data.error || 'Error al procesar archivo' };
    } catch (error) {
      console.error('Error in bulkSyncProducts:', error);
      return { success: false, message: 'Error de conexión con el servidor' };
    }
  };

  const applyLocalMovementStockDelta = (items = [], factor = 1) => {
    if (!Array.isArray(items) || items.length === 0) return;
    setProducts(prev => prev.map(prod => {
      const matchingItems = items.filter(it => String(it.productId) === String(prod.id));
      if (matchingItems.length === 0) return prod;
      let dU = 0, dP = 0, dB = 0;
      matchingItems.forEach(it => {
        dU += Number(it.qtyUnits || 0) * factor;
        dP += Number(it.qtyPounds || 0) * factor;
        dB += Number(it.qtyBaskets || 0) * factor;
      });
      return {
        ...prod,
        stockUnits: Number(prod.stockUnits || 0) + dU,
        stockPounds: Number(prod.stockPounds || 0) + dP,
        stockBaskets: Number(prod.stockBaskets || 0) + dB
      };
    }));
  };

  const addMovement = async (movement) => {
    const newMovement = {
      ...movement,
      id: movement.id || crypto.randomUUID(),
      auditUser: currentUser?.username || 'Sistema',
      createdAt: new Date().toISOString()
    };

    const queueOfflineMovement = () => {
      const factor = getMovementStockFactor(newMovement.type);
      applyLocalMovementStockDelta(newMovement.items, factor);
      setMovements(prev => [{ ...newMovement, offlinePending: true }, ...prev]);
      enqueueOfflineOperation({
        type: 'CREATE_MOVEMENT',
        module: 'movements',
        label: `Movimiento (${newMovement.type || 'operación'}): ${newMovement.refType || 'Doc'} #${newMovement.refNumber || 'S/N'}`,
        method: 'POST',
        endpoint: '/api/movements',
        body: newMovement,
        entityId: newMovement.id,
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return {
        success: true,
        offlineQueued: true,
        id: newMovement.id,
        message: 'Movimiento guardado sin internet (OnDemand). Se compartirá automáticamente al reconectar.'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineMovement();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/movements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newMovement)
      });
      if (res.ok) {
        await Promise.all([fetchProducts(), fetchMovements()]);
        return { success: true, id: newMovement.id };
      }
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineMovement();
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo registrar el movimiento.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineMovement();
      }
      console.error('Error adding movement:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const deleteMovement = async (id) => {
    const existingMov = movements.find(m => m.id === id);
    const queueOfflineDeleteMov = () => {
      if (existingMov) {
        const reverseFactor = -getMovementStockFactor(existingMov.type);
        applyLocalMovementStockDelta(existingMov.items, reverseFactor);
      }
      setMovements(prev => prev.filter(m => m.id !== id));
      enqueueOfflineOperation({
        type: 'DELETE_MOVEMENT',
        module: 'movements',
        label: `Eliminar movimiento #${existingMov?.refNumber || id}`,
        method: 'DELETE',
        endpoint: `/api/movements/${id}`,
        entityId: id,
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return {
        success: true,
        offlineQueued: true,
        message: 'Eliminación de movimiento en cola OnDemand.'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineDeleteMov();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/movements/${id}`, { method: 'DELETE' });
      if (res.ok) {
        await Promise.all([fetchProducts(), fetchMovements()]);
        return { success: true };
      }
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineDeleteMov();
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo eliminar el movimiento.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineDeleteMov();
      }
      console.error('Error deleting movement:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const updateMovement = async (id, updatedMovement) => {
    const existingMov = movements.find(m => String(m.id) === String(id));
    const baseVersion = existingMov
      ? {
          updatedAt: existingMov.updated_at || existingMov.updatedAt || null,
          date: existingMov.date
        }
      : null;

    const payload = { ...updatedMovement, auditUser: currentUser?.username || 'Sistema' };
    const queueOfflineUpdateMov = () => {
      if (existingMov && Array.isArray(existingMov.items) && existingMov.items.length > 0) {
        const oldReverseFactor = -getMovementStockFactor(existingMov.type);
        applyLocalMovementStockDelta(existingMov.items, oldReverseFactor);
      }
      const nextItems = Array.isArray(payload.items) ? payload.items : existingMov?.items;
      const nextType = payload.type ?? existingMov?.type;
      if (Array.isArray(nextItems) && nextItems.length > 0) {
        const newFactor = getMovementStockFactor(nextType);
        applyLocalMovementStockDelta(nextItems, newFactor);
      }
      setMovements(prev => prev.map(m => m.id === id ? { ...m, ...payload, offlinePending: true } : m));
      enqueueOfflineOperation({
        type: 'UPDATE_MOVEMENT',
        module: 'movements',
        label: `Actualizar movimiento #${updatedMovement.refNumber || existingMov?.refNumber || id}`,
        method: 'PUT',
        endpoint: `/api/movements/${id}`,
        body: payload,
        entityId: id,
        userId: currentUser?.id,
        username: currentUser?.username,
        baseVersion
      });
      return {
        success: true,
        offlineQueued: true,
        message: 'Actualización de movimiento guardada en OnDemand.'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineUpdateMov();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/movements/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (res.ok) {
        await Promise.all([fetchProducts(), fetchMovements()]);
        return { success: true };
      }
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineUpdateMov();
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo actualizar el movimiento.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineUpdateMov();
      }
      console.error('Error updating movement:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const adjustProductStock = async (productId, adjustment) => {
    const payload = { productId, ...adjustment, auditUser: currentUser?.username || 'Sistema' };
    const targetProduct = products.find(p => p.id === productId);
    const baseVersion = targetProduct
      ? {
          updatedAt: targetProduct.updated_at || targetProduct.updatedAt || null,
          stockUnits: targetProduct.stockUnits,
          stockPounds: targetProduct.stockPounds,
          stockBaskets: targetProduct.stockBaskets
        }
      : null;

    const queueOfflineAdjustment = () => {
      const tempId = adjustment.id || crypto.randomUUID();
      const nextUnits = Number(adjustment.stockUnits ?? adjustment.countedUnits ?? targetProduct?.stockUnits ?? 0);
      const nextPounds = Number(adjustment.stockPounds ?? adjustment.countedPounds ?? targetProduct?.stockPounds ?? 0);
      const nextBaskets = Number(adjustment.stockBaskets ?? adjustment.countedBaskets ?? targetProduct?.stockBaskets ?? 0);

      const updatedProd = {
        ...(targetProduct || { id: productId }),
        stockUnits: nextUnits,
        stockPounds: nextPounds,
        stockBaskets: nextBaskets
      };
      const offlineAdjustment = {
        ...payload,
        id: tempId,
        previousUnits: Number(targetProduct?.stockUnits ?? 0),
        previousPounds: Number(targetProduct?.stockPounds ?? 0),
        previousBaskets: Number(targetProduct?.stockBaskets ?? 0),
        countedUnits: nextUnits,
        countedPounds: nextPounds,
        countedBaskets: nextBaskets,
        offlinePending: true,
        created_at: new Date().toISOString()
      };
      setProducts(prev => prev.map(product =>
        product.id === productId ? updatedProd : product
      ));
      enqueueOfflineOperation({
        type: 'ADJUST_INVENTORY',
        module: 'inventory-count',
        label: `Ajuste físico de stock: ${targetProduct?.sku || productId}`,
        method: 'POST',
        endpoint: '/api/inventory-adjustments',
        body: { ...payload, id: tempId },
        entityId: productId,
        userId: currentUser?.id,
        username: currentUser?.username,
        baseVersion
      });
      return {
        success: true,
        offlineQueued: true,
        product: updatedProd,
        adjustment: offlineAdjustment,
        message: 'Ajuste físico guardado en modo OnDemand (sin internet).'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineAdjustment();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/inventory-adjustments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineAdjustment();
      }

      const data = await safeParseJson(res);

      if (!res.ok) {
        return { success: false, message: data.error || 'No fue posible actualizar el inventario.' };
      }

      setProducts(prev => prev.map(product =>
        product.id === productId ? { ...product, ...data.product } : product
      ));
      return { success: true, product: data.product, adjustment: data.adjustment };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineAdjustment();
      }
      console.error('Error adjusting product stock:', error);
      return { success: false, message: 'No se pudo conectar con el servidor.' };
    }
  };

  const fetchInventoryAdjustments = useCallback(async (productId = null) => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return [];
    try {
      const qs = productId ? `?productId=${encodeURIComponent(productId)}` : '';
      const res = await apiFetch(`${API_BASE_URL}/api/inventory-adjustments${qs}`);
      if (res.ok) {
        const data = await res.json();
        return Array.isArray(data) ? data : [];
      }
    } catch (error) {
      console.error('Error fetching inventory adjustments:', error);
    }
    return [];
  }, []);

  const addCategory = async (category, unit_type = 'units') => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/config/categories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: category, unit_type })
      });
      if (res.ok) {
        const cfgResp = await apiFetch(`${API_BASE_URL}/api/config`);
        if (cfgResp.ok) {
          const configRes = await cfgResp.json().catch(() => null);
          if (configRes && Array.isArray(configRes.categories)) {
            setCategories(configRes.categories.map(c => c.name));
            const units = {};
            configRes.categories.forEach(c => { units[c.name] = c.unit_type; });
            setCategoryUnits(units);
          }
        }
        return { success: true, message: 'Categoría agregada.' };
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo agregar la categoría.' };
    } catch (error) {
      console.error('Error adding category:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const deleteCategory = async (category) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/config/categories/${encodeURIComponent(category)}`, { method: 'DELETE' });
      if (res.ok) {
        setCategories(prev => prev.filter(c => c !== category));
        setCategoryUnits(prev => { const u = { ...prev }; delete u[category]; return u; });
        return { success: true, message: 'Categoría eliminada.' };
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo eliminar la categoría.' };
    } catch (error) {
      console.error('Error deleting category:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const addDocumentType = async (docType) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/config/document-types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: docType })
      });
      if (res.ok) {
        const cfgResp = await apiFetch(`${API_BASE_URL}/api/config`);
        if (cfgResp.ok) {
          const configRes = await cfgResp.json().catch(() => null);
          if (configRes && Array.isArray(configRes.docTypes)) {
            setDocumentTypes(configRes.docTypes.map(d => d.name));
          }
        }
        return { success: true, message: 'Tipo de documento agregado.' };
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo agregar el tipo de documento.' };
    } catch (error) {
      console.error('Error adding document type:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const deleteDocumentType = async (docType) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/config/document-types/${encodeURIComponent(docType)}`, { method: 'DELETE' });
      if (res.ok) {
        setDocumentTypes(prev => prev.filter(d => d !== docType));
        return { success: true, message: 'Tipo de documento eliminado.' };
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo eliminar el tipo de documento.' };
    } catch (error) {
      console.error('Error deleting document type:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  // Roles Management
  const fetchRoles = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/roles`);
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        setRoles(data);
        return data;
      }
      return [];
    } catch (e) {
      console.error('Error fetching roles:', e);
      return [];
    }
  }, []);

  const addRole = async (roleData) => {
    const guard = ensureOnlineForSensitiveAction('modificar roles y permisos');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...roleData, auditUser: currentUser?.username })
      });
      const data = await safeParseJson(res);
      if (res.ok) {
        await fetchRoles();
        return { success: true, id: data.id };
      }
      return { success: false, message: data.error || 'Error al crear el rol.' };
    } catch {
      return { success: false, message: 'Error al conectar con el servidor.' };
    }
  };

  const updateRole = async (id, roleData) => {
    const guard = ensureOnlineForSensitiveAction('modificar roles y permisos');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/roles/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...roleData, auditUser: currentUser?.username })
      });
      if (res.ok) {
        await fetchRoles();
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'Error al actualizar el rol.' };
    } catch {
      return { success: false, message: 'Error al conectar con el servidor.' };
    }
  };

  const deleteRole = async (id) => {
    const guard = ensureOnlineForSensitiveAction('modificar roles y permisos');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/roles/${id}?auditUser=${encodeURIComponent(currentUser?.username || '')}`, { method: 'DELETE' });
      if (res.ok) {
        setRoles(prev => prev.filter(r => r.id !== id));
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'No se pudo eliminar el rol.' };
    } catch {
      return { success: false, message: 'Error al conectar con el servidor.' };
    }
  };

  // Versions Management
  const addVersion = async (description, changes = [], author = 'Admin') => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/versions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description, changes, author: currentUser?.username || author })
      });
      if (res.ok) {
        const [verResp, base] = await Promise.all([
          apiFetch(`${API_BASE_URL}/api/versions`),
          loadSystemChangelog()
        ]);
        if (verResp.ok) {
          const versionsRes = await verResp.json().catch(() => null);
          if (Array.isArray(versionsRes)) {
            setVersions(mergeChangelog(versionsRes, base));
          }
        }
        return { success: true };
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'Error al registrar versión.' };
    } catch (error) {
      console.error('Error adding version:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const deleteVersion = async (id) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/versions/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setVersions(prev => prev.filter(v => v.id !== id));
        return { success: true, message: 'Versión eliminada.' };
      }
      const errData = await res.json().catch(() => ({}));
      return { success: false, message: errData.error || 'No se pudo eliminar la versión.' };
    } catch (error) {
      console.error('Error deleting version:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  // User Management
  const fetchUsers = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/users`);
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        setUsers(data);
        setCurrentUser(prev => {
          if (!prev?.id) return prev;
          const freshSelf = data.find(u => Number(u.id) === Number(prev.id));
          if (!freshSelf) return prev;
          const nextEmail = freshSelf.email || null;
          if (prev.username !== freshSelf.username || (prev.email || null) !== nextEmail) {
            const updatedSelf = { ...prev, username: freshSelf.username, email: nextEmail };
            try {
              localStorage.setItem('inv_current_user', JSON.stringify(updatedSelf));
            } catch {
              // noop
            }
            return updatedSelf;
          }
          return prev;
        });
        return data;
      }
      return [];
    } catch {
      return [];
    }
  }, []);

  const addUser = async (user) => {
    const guard = ensureOnlineForSensitiveAction('administrar cuentas de usuario');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...user, auditUser: currentUser?.username })
      });
      if (res.ok) {
        await fetchUsers();
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'Error al crear usuario.' };
    } catch {
      return { success: false, message: 'Error de conexión' };
    }
  };

  const updateUser = async (id, updatedUser) => {
    const guard = ensureOnlineForSensitiveAction('administrar cuentas de usuario');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/users/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...updatedUser, auditUser: currentUser?.username })
      });
      if (res.ok) {
        await fetchUsers();
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'Error al actualizar usuario.' };
    } catch (error) {
      console.error('Error updating user:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const updateUserPermissions = async (id, permissions) => {
    const guard = ensureOnlineForSensitiveAction('modificar permisos de acceso');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/users/${id}/permissions`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissions, auditUser: currentUser?.username })
      });
      if (res.ok) {
        await fetchUsers();
        // If updating self, refresh currentUser permissions immediately
        if (currentUser && Number(currentUser.id) === Number(id)) {
          const updated = { ...currentUser, permissions };
          setCurrentUser(updated);
          localStorage.setItem('inv_current_user', JSON.stringify(updated));
        }
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'Error al actualizar permisos.' };
    } catch {
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const deleteUser = async (id) => {
    const guard = ensureOnlineForSensitiveAction('administrar cuentas de usuario');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/users/${id}?auditUser=${encodeURIComponent(currentUser?.username || '')}`, { method: 'DELETE' });
      if (res.ok) {
        setUsers(prev => prev.filter(u => u.id !== id));
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'No se pudo eliminar el usuario.' };
    } catch {
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  // System Logs & Sessions
  const fetchSystemLogs = useCallback(async (filters = {}) => {
    try {
      const params = new URLSearchParams(filters);
      const res = await apiFetch(`${API_BASE_URL}/api/system-logs?${params.toString()}`);
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        setSystemLogs(data);
        return data;
      }
      return [];
    } catch {
      return [];
    }
  }, []);

  const fetchActiveSessions = useCallback(async () => {
    try {
      if (currentUserId) {
        const storedSessionId = sessionIdRef.current || localStorage.getItem('inv_session_id');
        try {
          const hbRes = await apiFetch(`${API_BASE_URL}/api/active-sessions/heartbeat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: storedSessionId,
              userId: currentUserId,
              username: currentUsername,
              userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : ''
            })
          });
          if (hbRes.ok) {
            const hbData = await hbRes.json().catch(() => ({}));
            if (hbData.sessionId && hbData.sessionId !== sessionIdRef.current) {
              sessionIdRef.current = hbData.sessionId;
              setSessionId(hbData.sessionId);
              localStorage.setItem('inv_session_id', hbData.sessionId);
            }
          }
        } catch {}
      }

      const res = await apiFetch(`${API_BASE_URL}/api/active-sessions`);
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        setActiveSessions(data);
        return data;
      }
      return [];
    } catch {
      return [];
    }
  }, [currentUserId, currentUsername]);

  const disconnectSession = async (id) => {
    const guard = ensureOnlineForSensitiveAction('desconectar una sesión activa');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/active-sessions/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setActiveSessions(prev => prev.filter(s => s.id !== id));
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'No se pudo finalizar la sesión.' };
    } catch {
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  // Notifications
  const fetchNotifications = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/notifications?userId=${currentUserId || ''}`);
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        setNotifications(data);
        return data;
      }
      return [];
    } catch {
      return [];
    }
  }, [currentUserId]);

  const addNotification = async (notif) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/notifications`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(notif)
      });
      if (res.ok) {
        await fetchNotifications();
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'Error al enviar la notificación.' };
    } catch {
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const markNotificationAsRead = async (id) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/notifications/${id}/read`, { method: 'PUT' });
      if (res.ok) {
        setNotifications(prev => prev.map(n => n.id === id ? { ...n, isRead: 1 } : n));
      }
    } catch {}
  };

  const markAllNotificationsAsRead = async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/notifications/read-all`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: currentUser?.id })
      });
      if (!res.ok) return;
      const isAdminUser = isStrictAdmin(currentUser);
      setNotifications(prev => prev.map(n => {
        if (
          isAdminUser ||
          (n.userId !== null && n.userId !== undefined && String(n.userId) === String(currentUser?.id))
        ) {
          return { ...n, isRead: 1 };
        }
        return n;
      }));
    } catch {}
  };

  const updateSettings = async (newSettings) => {
    const prevSettings = settings;
    const updated = { ...settings, ...newSettings };
    setSettings(updated);
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      enqueueOfflineOperation({
        type: 'UPDATE_SETTINGS',
        module: 'settings',
        label: `Actualizar configuración del sistema (${updated.name || 'Inventario Pro'})`,
        method: 'POST',
        endpoint: '/api/settings',
        body: updated,
        entityId: 'settings',
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return { success: true, offlineQueued: true };
    }
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updated)
      });
      if (res.ok) {
        return { success: true };
      }
      if (isNetworkOrOfflineError(null, res)) {
        enqueueOfflineOperation({
          type: 'UPDATE_SETTINGS',
          module: 'settings',
          label: `Actualizar configuración del sistema (${updated.name || 'Inventario Pro'})`,
          method: 'POST',
          endpoint: '/api/settings',
          body: updated,
          entityId: 'settings',
          userId: currentUser?.id,
          username: currentUser?.username
        });
        return { success: true, offlineQueued: true };
      }
      setSettings(prevSettings);
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'Error al guardar la configuración.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        enqueueOfflineOperation({
          type: 'UPDATE_SETTINGS',
          module: 'settings',
          label: `Actualizar configuración del sistema (${updated.name || 'Inventario Pro'})`,
          method: 'POST',
          endpoint: '/api/settings',
          body: updated,
          entityId: 'settings',
          userId: currentUser?.id,
          username: currentUser?.username
        });
        return { success: true, offlineQueued: true };
      }
      setSettings(prevSettings);
      console.error('Error updating settings:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const updateCategoryUnit = async (category, unit) => {
    const prevUnit = categoryUnits[category];
    const queueOfflineCategoryUnit = () => {
      enqueueOfflineOperation({
        type: 'UPDATE_CATEGORY_UNIT',
        module: 'settings',
        label: `Cambiar unidad de categoría ${category} a ${unit}`,
        method: 'PUT',
        endpoint: `/api/config/categories/${encodeURIComponent(category)}`,
        body: { unit_type: unit },
        entityId: category,
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return {
        success: true,
        offlineQueued: true,
        message: 'Unidad de categoría guardada localmente (OnDemand).'
      };
    };

    setCategoryUnits(prev => ({ ...prev, [category]: unit }));

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineCategoryUnit();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/config/categories/${encodeURIComponent(category)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unit_type: unit })
      });
      if (res.ok) {
        return { success: true, message: 'Unidad de categoría actualizada.' };
      }
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineCategoryUnit();
      }
      setCategoryUnits(prev => {
        const next = { ...prev };
        if (prevUnit === undefined) delete next[category];
        else next[category] = prevUnit;
        return next;
      });
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'No se pudo actualizar la unidad de la categoría.' };
    } catch (error) {
      if (isNetworkOrOfflineError(error)) {
        return queueOfflineCategoryUnit();
      }
      setCategoryUnits(prev => {
        const next = { ...prev };
        if (prevUnit === undefined) delete next[category];
        else next[category] = prevUnit;
        return next;
      });
      console.error('Error updating category unit:', error);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  // Daily Cuts (Cortes Diarios Congelados)
  const fetchDailyCuts = useCallback(async (options = {}) => {
    const summaryOnly = Boolean(options && options.summary);
    const url = summaryOnly
      ? `${API_BASE_URL}/api/daily-cuts?summary=1`
      : `${API_BASE_URL}/api/daily-cuts`;
    try {
      const res = await apiFetch(url);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          const prevList = Array.isArray(dailyCutsRef.current) ? dailyCutsRef.current : [];
          const prevById = new Map(prevList.map(item => [String(item.id), item]));
          const serverIds = new Set(data.map(item => String(item.id)));

          const mergedServer = data.map(item => {
            const existing = prevById.get(String(item.id));
            if (existing && item.isSummaryOnly) {
              const keepCongelados = Array.isArray(existing.congeladosData) && existing.congeladosData.length > 0;
              const keepPreparados = Array.isArray(existing.preparadosData) && existing.preparadosData.length > 0;
              const keepServices = Array.isArray(existing.servicesData) && existing.servicesData.length > 0;
              if (keepCongelados || keepPreparados || keepServices) {
                return {
                  ...existing,
                  ...item,
                  isSummaryOnly: false,
                  congeladosData: keepCongelados ? existing.congeladosData : (item.congeladosData || []),
                  preparadosData: keepPreparados ? existing.preparadosData : (item.preparadosData || []),
                  servicesData: keepServices ? existing.servicesData : (item.servicesData || [])
                };
              }
            }
            return item;
          });

          const pendingLocalOnly = prevList.filter(
            item => item?.offlinePending && !serverIds.has(String(item.id))
          );
          const nextCuts = [...pendingLocalOnly, ...mergedServer];
          dailyCutsRef.current = nextCuts;
          setDailyCuts(nextCuts);
          saveLocalSnapshot('dailyCuts', nextCuts);
          return nextCuts;
        }
      }
      return dailyCutsRef.current;
    } catch (e) {
      console.error('Error fetching daily cuts:', e);
      return dailyCutsRef.current;
    }
  }, []);

  const fetchDailyCutById = useCallback(async (id) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/daily-cuts/${id}`);
      if (res.ok) {
        const data = await res.json();
        saveLocalSnapshot(`dailyCut_${id}`, data);
        return data;
      }
      return loadLocalSnapshot(`dailyCut_${id}`, null);
    } catch (e) {
      console.error('Error fetching daily cut by id:', e);
      return loadLocalSnapshot(`dailyCut_${id}`, null);
    }
  }, []);

  const createDailyCut = async (cutData) => {
    const cutId = cutData.id || crypto.randomUUID();
    const payload = {
      ...cutData,
      id: cutId,
      created_by: currentUser?.username || 'admin'
    };

    const queueOfflineDailyCut = () => {
      const localCut = {
        ...payload,
        id: cutId,
        offlinePending: true,
        created_at: new Date().toISOString()
      };
      setDailyCuts(prev => [localCut, ...prev.filter(c => String(c.id) !== String(cutId))]);
      saveLocalSnapshot(`dailyCut_${cutId}`, localCut);
      enqueueOfflineOperation({
        type: 'CREATE_DAILY_CUT',
        module: 'summary2',
        label: `Congelar Corte Diario (${payload.startDate || ''} a ${payload.endDate || ''})`,
        method: 'POST',
        endpoint: '/api/daily-cuts',
        body: payload,
        entityId: cutId,
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return {
        success: true,
        offlineQueued: true,
        id: cutId,
        message: 'Corte diario congelado en modo OnDemand. Se compartirá al reconectar.'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineDailyCut();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/daily-cuts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineDailyCut();
      }
      const data = await safeParseJson(res);
      if (res.ok && data.success) {
        await fetchDailyCuts();
        return { success: true, ...data };
      }
      return { success: false, message: data.error || 'Error al congelar corte' };
    } catch (e) {
      if (isNetworkOrOfflineError(e)) {
        return queueOfflineDailyCut();
      }
      console.error('Error creating daily cut:', e);
      return { success: false, message: 'Error de conexión con el servidor' };
    }
  };

  const updateDailyCut = async (id, updateData) => {
    const existingCut = dailyCuts.find(c => String(c.id) === String(id));
    const baseVersion = existingCut
      ? { updatedAt: existingCut.updated_at || existingCut.updatedAt || null }
      : null;

    const queueOfflineUpdateCut = () => {
      setDailyCuts(prev => prev.map(c => (String(c.id) === String(id) ? { ...c, ...updateData, offlinePending: true } : c)));
      const cachedCut = loadLocalSnapshot(`dailyCut_${id}`, null);
      const mergedCut = { ...(cachedCut || existingCut || { id }), ...updateData, id, offlinePending: true };
      saveLocalSnapshot(`dailyCut_${id}`, mergedCut);
      enqueueOfflineOperation({
        type: 'UPDATE_DAILY_CUT',
        module: 'summary2',
        label: `Actualizar Corte Diario #${id}`,
        method: 'PUT',
        endpoint: `/api/daily-cuts/${id}`,
        body: updateData,
        entityId: String(id),
        userId: currentUser?.id,
        username: currentUser?.username,
        baseVersion
      });
      return {
        success: true,
        offlineQueued: true,
        message: 'Corte diario actualizado localmente (OnDemand).'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineUpdateCut();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/daily-cuts/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updateData)
      });
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineUpdateCut();
      }
      const data = await safeParseJson(res);
      if (res.ok && data.success) {
        await fetchDailyCuts();
        return { success: true, ...data };
      }
      return { success: false, message: data.error || 'Error al actualizar corte' };
    } catch (e) {
      if (isNetworkOrOfflineError(e)) {
        return queueOfflineUpdateCut();
      }
      console.error('Error updating daily cut:', e);
      return { success: false, message: 'Error de conexión con el servidor' };
    }
  };

  const setDailyCutLockStatus = async (id, isLocked, reason = '') => {
    const guard = ensureOnlineForSensitiveAction('desbloquear o cambiar el bloqueo de un corte diario');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/daily-cuts/${id}/lock-status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isLocked, reason })
      });
      const data = await safeParseJson(res);
      if (res.ok && data.success) {
        await fetchDailyCuts();
        return { success: true, isLocked: data.isLocked };
      }
      return { success: false, message: data.error || 'Error al cambiar estado de bloqueo' };
    } catch {
      return { success: false, message: 'Error de conexión con el servidor' };
    }
  };

  const deleteDailyCut = async (id) => {
    const guard = ensureOnlineForSensitiveAction('eliminar un corte diario');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/daily-cuts/${id}`, { method: 'DELETE' });
      if (res.ok) {
        await fetchDailyCuts();
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'No se pudo eliminar el corte diario.' };
    } catch (e) {
      console.error('Error deleting daily cut:', e);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  // Insurance Cuts (Cortes de Seguro Congelados)
  const fetchInsuranceCuts = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/insurance-cuts`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          const prevList = Array.isArray(insuranceCutsRef.current) ? insuranceCutsRef.current : [];
          const serverIds = new Set(data.map(item => String(item.id)));
          const pendingLocalOnly = prevList.filter(
            item => item?.offlinePending && !serverIds.has(String(item.id))
          );
          const nextCuts = [...pendingLocalOnly, ...data];
          insuranceCutsRef.current = nextCuts;
          setInsuranceCuts(nextCuts);
          saveLocalSnapshot('insuranceCuts', nextCuts);
          return nextCuts;
        }
      }
      const cached = loadLocalSnapshot('insuranceCuts', []);
      insuranceCutsRef.current = Array.isArray(cached) ? cached : [];
      return insuranceCutsRef.current;
    } catch (e) {
      console.error('Error fetching insurance cuts:', e);
      const cached = loadLocalSnapshot('insuranceCuts', []);
      insuranceCutsRef.current = Array.isArray(cached) ? cached : [];
      return insuranceCutsRef.current;
    }
  }, []);

  const fetchInsuranceCutById = useCallback(async (id) => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/insurance-cuts/${id}`);
      if (res.ok) {
        const data = await res.json();
        saveLocalSnapshot(`insuranceCut_${id}`, data);
        return data;
      }
      return loadLocalSnapshot(`insuranceCut_${id}`, null);
    } catch (e) {
      console.error('Error fetching insurance cut by id:', e);
      return loadLocalSnapshot(`insuranceCut_${id}`, null);
    }
  }, []);

  const fetchVersions = useCallback(async () => {
    try {
      const [verResp, base] = await Promise.all([
        apiFetch(`${API_BASE_URL}/api/versions`),
        loadSystemChangelog()
      ]);
      if (verResp.ok) {
        const versionsRes = await verResp.json().catch(() => null);
        if (Array.isArray(versionsRes)) {
          const merged = mergeChangelog(versionsRes, base);
          setVersions(merged);
          return merged;
        }
      }
    } catch (e) {
      console.error('Error fetching versions:', e);
    }
    return null;
  }, []);

  const fetchSettingsAndConfig = useCallback(async () => {
    try {
      const [configRes, settingsRes] = await Promise.all([
        fetchJsonOrNull(`${API_BASE_URL}/api/config`),
        fetchJsonOrNull(`${API_BASE_URL}/api/settings`),
        fetchContractRates()
      ]);
      if (configRes && !configRes.error) {
        if (Array.isArray(configRes.categories)) {
          setCategories(configRes.categories.map(c => c.name));
          const units = {};
          configRes.categories.forEach(c => { units[c.name] = c.unit_type; });
          setCategoryUnits(units);
        }
        if (Array.isArray(configRes.docTypes)) {
          setDocumentTypes(configRes.docTypes.map(d => d.name));
        }
      }
      if (settingsRes && !settingsRes.error && settingsRes.name) {
        setSettings(settingsRes);
      }
    } catch (e) {
      console.error('Error fetching settings and config:', e);
    }
  }, [fetchJsonOrNull, fetchContractRates]);

  const refreshModule = useCallback(async (moduleName) => {
    if (!currentUserId) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    try {
      switch (moduleName) {
        case 'products':
          await fetchProducts();
          break;
        case 'movements':
          await fetchMovements();
          break;
        case 'inventory-count':
          await fetchProducts();
          break;
        case 'dashboard':
        case 'summary':
          await Promise.all([fetchProducts(), fetchMovements()]);
          break;
        case 'users':
        case 'roles':
        case 'security-users':
        case 'security-roles':
        case 'security-access':
          await Promise.all([fetchUsers(), fetchRoles()]);
          break;
        case 'security':
        case 'security-sessions':
          await Promise.all([fetchUsers(), fetchRoles(), fetchActiveSessions()]);
          break;
        case 'security-logs':
          await fetchSystemLogs();
          break;
        case 'security-notifications':
          await fetchNotifications();
          break;
        case 'security-changelog':
          await fetchVersions();
          break;
        case 'settings':
          await fetchSettingsAndConfig();
          break;
        case 'summary2':
        case 'cut-history':
          await fetchDailyCuts({ summary: true });
          break;
        case 'insurance':
          await fetchInsuranceCuts();
          break;
        default:
          break;
      }
    } catch (err) {
      console.error(`Error al refrescar módulo ${moduleName}:`, err);
    }
  }, [
    currentUserId,
    fetchProducts,
    fetchMovements,
    fetchUsers,
    fetchRoles,
    fetchActiveSessions,
    fetchSystemLogs,
    fetchNotifications,
    fetchVersions,
    fetchSettingsAndConfig,
    fetchDailyCuts,
    fetchInsuranceCuts
  ]);

  const createInsuranceCut = async (cutData) => {
    const cutId = cutData.id || crypto.randomUUID();
    const payload = {
      ...cutData,
      id: cutId,
      created_by: currentUser?.username || 'admin'
    };

    const queueOfflineInsuranceCut = () => {
      const localCut = { ...payload, id: cutId, offlinePending: true, created_at: new Date().toISOString() };
      const existing = Array.isArray(insuranceCutsRef.current) && insuranceCutsRef.current.length > 0
        ? insuranceCutsRef.current
        : loadLocalSnapshot('insuranceCuts', []);
      const nextList = [localCut, ...(Array.isArray(existing) ? existing.filter(c => String(c.id) !== String(cutId)) : [])];
      insuranceCutsRef.current = nextList;
      setInsuranceCuts(nextList);
      saveLocalSnapshot('insuranceCuts', nextList);
      saveLocalSnapshot(`insuranceCut_${cutId}`, localCut);
      enqueueOfflineOperation({
        type: 'CREATE_INSURANCE_CUT',
        module: 'insurance',
        label: `Congelar Corte de Seguro (${payload.cutoffDate || payload.endDate || ''})`,
        method: 'POST',
        endpoint: '/api/insurance-cuts',
        body: payload,
        entityId: cutId,
        userId: currentUser?.id,
        username: currentUser?.username
      });
      return {
        success: true,
        offlineQueued: true,
        id: cutId,
        message: 'Corte de seguro guardado en OnDemand (sin internet).'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineInsuranceCut();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/insurance-cuts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineInsuranceCut();
      }
      const data = await safeParseJson(res);
      if (res.ok && data.success) {
        await fetchInsuranceCuts();
        return { success: true, ...data };
      }
      return { success: false, message: data.error || 'Error al congelar corte de seguro' };
    } catch (e) {
      if (isNetworkOrOfflineError(e)) {
        return queueOfflineInsuranceCut();
      }
      console.error('Error creating insurance cut:', e);
      return { success: false, message: 'Error de conexión con el servidor' };
    }
  };

  const updateInsuranceCut = async (id, updateData) => {
    const existingInsList = Array.isArray(insuranceCutsRef.current) && insuranceCutsRef.current.length > 0
      ? insuranceCutsRef.current
      : loadLocalSnapshot('insuranceCuts', []);
    const existingIns = Array.isArray(existingInsList)
      ? existingInsList.find(c => String(c.id) === String(id))
      : null;
    const baseVersion = existingIns
      ? { updatedAt: existingIns.updated_at || existingIns.updatedAt || null }
      : null;

    const queueOfflineUpdateInsCut = () => {
      const nextList = Array.isArray(existingInsList)
        ? existingInsList.map(c => (String(c.id) === String(id) ? { ...c, ...updateData, offlinePending: true } : c))
        : [];
      insuranceCutsRef.current = nextList;
      setInsuranceCuts(nextList);
      saveLocalSnapshot('insuranceCuts', nextList);
      const cachedCut = loadLocalSnapshot(`insuranceCut_${id}`, null);
      const mergedCut = { ...(cachedCut || existingIns || { id }), ...updateData, id, offlinePending: true };
      saveLocalSnapshot(`insuranceCut_${id}`, mergedCut);

      enqueueOfflineOperation({
        type: 'UPDATE_INSURANCE_CUT',
        module: 'insurance',
        label: `Actualizar Corte de Seguro #${id}`,
        method: 'PUT',
        endpoint: `/api/insurance-cuts/${id}`,
        body: updateData,
        entityId: String(id),
        userId: currentUser?.id,
        username: currentUser?.username,
        baseVersion
      });
      return {
        success: true,
        offlineQueued: true,
        message: 'Corte de seguro actualizado localmente (OnDemand).'
      };
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return queueOfflineUpdateInsCut();
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/insurance-cuts/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updateData)
      });
      if (isNetworkOrOfflineError(null, res)) {
        return queueOfflineUpdateInsCut();
      }
      const data = await safeParseJson(res);
      if (res.ok && data.success) {
        await fetchInsuranceCuts();
        return { success: true, ...data };
      }
      return { success: false, message: data.error || 'Error al actualizar corte de seguro' };
    } catch (e) {
      if (isNetworkOrOfflineError(e)) {
        return queueOfflineUpdateInsCut();
      }
      console.error('Error updating insurance cut:', e);
      return { success: false, message: 'Error de conexión con el servidor' };
    }
  };

  const setInsuranceCutLockStatus = async (id, isLocked, reason = '') => {
    const guard = ensureOnlineForSensitiveAction('desbloquear o cambiar el bloqueo de un corte de seguro');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/insurance-cuts/${id}/lock-status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isLocked, reason })
      });
      const data = await safeParseJson(res);
      if (res.ok && data.success) {
        await fetchInsuranceCuts();
        return { success: true, isLocked: data.isLocked };
      }
      return { success: false, message: data.error || 'Error al cambiar estado de bloqueo del corte de seguro' };
    } catch {
      return { success: false, message: 'Error de conexión con el servidor' };
    }
  };

  const deleteInsuranceCut = async (id) => {
    const guard = ensureOnlineForSensitiveAction('eliminar un corte de seguro');
    if (!guard.allowed) return { success: false, message: guard.message };
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/insurance-cuts/${id}`, { method: 'DELETE' });
      if (res.ok) {
        await fetchInsuranceCuts();
        return { success: true };
      }
      const errData = await safeParseJson(res);
      return { success: false, message: errData.error || 'No se pudo eliminar el corte de seguro.' };
    } catch (e) {
      console.error('Error deleting insurance cut:', e);
      return { success: false, message: 'Error de conexión con el servidor.' };
    }
  };

  const syncCurrentUserEmail = useCallback((nextEmail) => {
    const normalized = String(nextEmail || '').trim().toLowerCase() || null;
    setCurrentUser((prev) => {
      if (!prev?.id || (prev.email || null) === normalized) return prev;
      const updated = { ...prev, email: normalized };
      try {
        localStorage.setItem('inv_current_user', JSON.stringify(updated));
      } catch {
        // noop
      }
      return updated;
    });
    setUsers((prev) => (
      Array.isArray(prev)
        ? prev.map((u) => (Number(u?.id) === Number(currentUserId) ? { ...u, email: normalized } : u))
        : prev
    ));
  }, [currentUserId]);

  // Secure Server-Side Login (soporta usuario o correo electrónico)
  const login = async (identifier, password) => {
    const cleanUser = (identifier || '').trim();
    const cleanPass = (password || '').trim();

    if (!cleanUser || !cleanPass) {
      return { success: false, message: 'Ingresa tu usuario o correo electrónico y contraseña.' };
    }

    try {
      const res = await apiFetch(`${API_BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: cleanUser, identifier: cleanUser, password: cleanPass })
      });

      const data = await safeParseJson(res);

      if (res.ok && data.success) {
        await clearSensitiveOfflineSnapshots();
        localStorage.setItem('inv_token', data.token);
        localStorage.setItem('inv_current_user', JSON.stringify(data.user));
        localStorage.setItem('inv_session_id', data.sessionId);
        setActiveOfflineUser(data.user);
        setCurrentUser(data.user);
        setSessionId(data.sessionId);
        await refreshData();
        return { success: true };
      }

      return { success: false, message: data.error || 'Credenciales incorrectas.' };
    } catch (error) {
      console.error('Login request failed:', error);
      return { success: false, message: 'Error de conexión con el servidor. Verifica que el backend esté en ejecución.' };
    }
  };

  const logout = async () => {
    try {
      if (currentUser) {
        await apiFetch(`${API_BASE_URL}/api/auth/logout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: currentUser.id,
            username: currentUser.username,
            sessionId
          })
        });
      }
    } catch (e) {
      console.error('Logout error:', e);
    } finally {
      // Proteger las operaciones pendientes del usuario saliente sin eliminarlas y purgar snapshots sensibles
      await clearSensitiveSessionState({ loggedOut: true });
      localStorage.removeItem('inv_current_user');
      localStorage.removeItem('inv_session_id');
      localStorage.removeItem('inv_token');
    }
  };

  const totalStock = useMemo(
    () => products.reduce((acc, curr) => acc + Number(curr.stockUnits || 0), 0),
    [products]
  );
  const downloadBackup = async () => {
    const guard = ensureOnlineForSensitiveAction('descargar copia de seguridad');
    if (!guard.allowed) {
      throw new Error(guard.message);
    }
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/system/backup`);
      if (!res.ok) {
        const errData = await safeParseJson(res);
        throw new Error(errData.error || 'Error al generar la copia de seguridad');
      }
      const data = await safeParseJson(res);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const filename = `backup_inventario_${toLocalDateISO()}_${Date.now()}.json`;
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      return { success: true, filename, meta: data.meta };
    } catch (error) {
      console.error('Download backup error:', error);
      throw error;
    }
  };

  const restoreBackup = async (backupData) => {
    const guard = ensureOnlineForSensitiveAction('restaurar copia de seguridad');
    if (!guard.allowed) {
      throw new Error(guard.message);
    }
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/system/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backup: backupData })
      });
      const data = await safeParseJson(res);
      if (!res.ok) {
        throw new Error(data.error || 'Error al restaurar la copia de seguridad');
      }
      await refreshData();
      return data;
    } catch (error) {
      console.error('Restore backup error:', error);
      throw error;
    }
  };

  const getDatabaseStats = async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/system/database-stats`);
      if (!res.ok) throw new Error('Error al obtener estadísticas de base de datos');
      return await res.json();
    } catch (error) {
      console.error('Get db stats error:', error);
      return null;
    }
  };

  const currentVersion = versions.length > 0 ? versions[0] : null;
  const unreadNotificationsCount = useMemo(
    () => notifications.filter(n => !n.isRead).length,
    [notifications]
  );

  const themeContextValue = useMemo(
    () => ({ theme, setTheme }),
    [theme, setTheme]
  );

  const syncStatusContextValue = useMemo(() => ({
    currentUser,
    onDemandStatus,
    offlineQueue,
    syncedHistory,
    otherUsersPending,
    lastServerSyncAt,
    fetchIncrementalChanges,
    getEntitySyncState,
    retryOfflineQueueItem,
    ensureOnlineForSensitiveAction,
    syncOnDemandNow,
    checkOnDemandConnection,
    removeOfflineQueueItem,
    clearAllOfflineQueue,
    importOfflineQueueItems
  }), [
    currentUser,
    onDemandStatus,
    offlineQueue,
    syncedHistory,
    otherUsersPending,
    lastServerSyncAt,
    fetchIncrementalChanges,
    getEntitySyncState,
    retryOfflineQueueItem,
    ensureOnlineForSensitiveAction,
    syncOnDemandNow,
    checkOnDemandConnection,
    removeOfflineQueueItem,
    clearAllOfflineQueue,
    importOfflineQueueItems
  ]);

  const contextValue = useMemo(() => ({
    products,
    movements,
    categories,
    documentTypes,
    users,
    roles,
    currentUser,
    sessionId,
    isAdmin: isStrictAdmin(currentUser),
    isUserAdmin,
    settings,
    categoryUnits,
    versions,
    currentVersion,
    dailyCuts,
    insuranceCuts,
    systemLogs,
    recentFailedLogins,
    activeSessions,
    notifications,
    unreadNotificationsCount,
    loading,
    hasPermission,
    canView,
    canCreate,
    canEdit,
    canDelete,
    canExport,
    downloadBackup,
    restoreBackup,
    getDatabaseStats,
    logAuditEvent,
    addProduct,
    updateProduct,
    adjustProductStock,
    fetchInventoryAdjustments,
    deleteProduct,
    bulkSyncProducts,
    addMovement,
    updateMovement,
    deleteMovement,
    addCategory,
    deleteCategory,
    addDocumentType,
    deleteDocumentType,
    addUser,
    updateUser,
    deleteUser,
    updateUserPermissions,
    fetchUsers,
    fetchRoles,
    addRole,
    updateRole,
    deleteRole,
    fetchSystemLogs,
    fetchActiveSessions,
    disconnectSession,
    fetchNotifications,
    addNotification,
    markNotificationAsRead,
    markAllNotificationsAsRead,
    addVersion,
    deleteVersion,
    updateSettings,
    updateCategoryUnit,
    fetchDailyCuts,
    fetchDailyCutById,
    createDailyCut,
    updateDailyCut,
    setDailyCutLockStatus,
    deleteDailyCut,
    cutHistoryModalOpen,
    setCutHistoryModalOpen,
    openCutHistoryModal,
    closeCutHistoryModal,
    selectedCutForSummary,
    setSelectedCutForSummary,
    activeDailyCutId,
    setActiveDailyCutId,
    fetchInsuranceCuts,
    fetchInsuranceCutById,
    createInsuranceCut,
    updateInsuranceCut,
    setInsuranceCutLockStatus,
    deleteInsuranceCut,
    contractRates,
    fetchContractRates,
    sipeContractStatus,
    checkSipeContract,
    fetchProducts,
    fetchMovements,
    refreshModule,
    refreshData,
    login,
    logout,
    syncCurrentUserEmail,
    totalStock,
    theme,
    setTheme,
    // OnDemand Offline-First & Sync API
    onDemandStatus,
    offlineQueue,
    syncedHistory,
    otherUsersPending,
    lastServerSyncAt,
    fetchIncrementalChanges,
    getEntitySyncState,
    retryOfflineQueueItem,
    ensureOnlineForSensitiveAction,
    syncOnDemandNow,
    checkOnDemandConnection,
    removeOfflineQueueItem,
    clearAllOfflineQueue,
    importOfflineQueueItems
  }), [
    products,
    movements,
    categories,
    documentTypes,
    users,
    roles,
    currentUser,
    settings,
    categoryUnits,
    versions,
    currentVersion,
    dailyCuts,
    insuranceCuts,
    systemLogs,
    recentFailedLogins,
    activeSessions,
    notifications,
    unreadNotificationsCount,
    loading,
    sessionId,
    isUserAdmin,
    hasPermission,
    canView,
    canCreate,
    canEdit,
    canDelete,
    canExport,
    cutHistoryModalOpen,
    openCutHistoryModal,
    closeCutHistoryModal,
    selectedCutForSummary,
    activeDailyCutId,
    contractRates,
    sipeContractStatus,
    fetchUsers,
    fetchRoles,
    fetchSystemLogs,
    fetchActiveSessions,
    fetchNotifications,
    fetchDailyCuts,
    fetchDailyCutById,
    fetchInsuranceCuts,
    fetchInsuranceCutById,
    fetchContractRates,
    fetchProducts,
    fetchMovements,
    fetchInventoryAdjustments,
    refreshModule,
    refreshData,
    syncCurrentUserEmail,
    totalStock,
    theme,
    setTheme,
    onDemandStatus,
    offlineQueue,
    syncedHistory,
    otherUsersPending,
    lastServerSyncAt,
    fetchIncrementalChanges,
    getEntitySyncState,
    retryOfflineQueueItem,
    ensureOnlineForSensitiveAction,
    syncOnDemandNow,
    checkOnDemandConnection,
    removeOfflineQueueItem,
    clearAllOfflineQueue,
    importOfflineQueueItems
  ]);

  return (
    <ThemeContext.Provider value={themeContextValue}>
      <SyncStatusContext.Provider value={syncStatusContextValue}>
        <InventoryContext.Provider value={contextValue}>
          {children}
        </InventoryContext.Provider>
      </SyncStatusContext.Provider>
    </ThemeContext.Provider>
  );
};
