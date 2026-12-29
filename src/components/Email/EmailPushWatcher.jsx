import { useEffect, useRef } from 'react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import { emailApiFetch, safeReadJson } from '../../utils/emailSettingsUtils';
import {
  getNotificationPermission,
  loadEmailPushState,
  saveEmailPushState,
  buildIncomingEmailNotificationPayload,
  buildFailedEmailNotificationPayload,
  showSystemPushNotification
} from '../../utils/emailPushNotifications';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

/**
 * Monitor global ligero de correo en segundo plano:
 * - Detecta nuevos correos recibidos en INBOX y envíos fallidos (no enviados)
 * - Emite notificaciones Push nativas (vía Service Worker o Notification API)
 * - Escucha clics en notificaciones para abrir directamente Correo Corporativo (Bandeja o Historial)
 */
const EmailPushWatcher = ({ onOpenEmail }) => {
  const { currentUser, canView, fetchNotifications } = useInventory();
  const onOpenEmailRef = useRef(onOpenEmail);
  const fetchNotificationsRef = useRef(fetchNotifications);
  const inFlightRef = useRef(false);

  useEffect(() => {
    onOpenEmailRef.current = onOpenEmail;
  }, [onOpenEmail]);

  useEffect(() => {
    fetchNotificationsRef.current = fetchNotifications;
  }, [fetchNotifications]);

  // Escuchar clics desde notificaciones del Service Worker y del fallback window.Notification
  useEffect(() => {
    const handleOpenPayload = (payload) => {
      if (!payload || typeof payload !== 'object') return;
      onOpenEmailRef.current?.({
        tab: payload.tab === 'history' ? 'history' : 'inbox',
        uid: payload.uid || null,
        ts: Date.now()
      });
    };

    const handleCustomClick = (e) => handleOpenPayload(e?.detail);
    const handleSwMessage = (e) => {
      if (e?.data?.type === 'EMAIL_NOTIFICATION_CLICK') {
        handleOpenPayload(e.data.payload);
      }
    };

    window.addEventListener('email:notification-click', handleCustomClick);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    // Soporte deep-link si la PWA fue abierta desde una notificación cerrada (/?view=email&tab=...)
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('view') === 'email') {
        const tabParam = params.get('tab') === 'history' ? 'history' : 'inbox';
        handleOpenPayload({ view: 'email', tab: tabParam });
        params.delete('view');
        params.delete('tab');
        const nextSearch = params.toString();
        const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash || ''}`;
        window.history.replaceState({}, '', cleanUrl);
      }
    } catch {
      // noop
    }

    return () => {
      window.removeEventListener('email:notification-click', handleCustomClick);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, []);

  const userId = currentUser?.id || null;
  const allowEmail = Boolean(userId && canView('email'));

  useEffect(() => {
    if (!allowEmail) return undefined;

    let cancelled = false;
    let timerId = null;
    let initTimerId = null;
    let intervalMinutes = 2;
    let configuredEmail = '';
    let pushNotifyIncoming = true;
    let pushNotifyFailed = true;

    const clearTimer = () => {
      if (initTimerId) {
        clearTimeout(initTimerId);
        initTimerId = null;
      }
      if (timerId) {
        clearInterval(timerId);
        timerId = null;
      }
    };

    const runCheck = async () => {
      if (cancelled || inFlightRef.current) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (!configuredEmail || intervalMinutes <= 0) return;
      if (!pushNotifyIncoming && !pushNotifyFailed) return;

      const prevState = loadEmailPushState(userId, configuredEmail);
      // Deduplicación entre múltiples pestañas abiertas: evitar sondeos duplicados en < 45 s
      if (prevState.lastPollAt && (Date.now() - prevState.lastPollAt) < 45 * 1000) {
        return;
      }

      inFlightRef.current = true;
      saveEmailPushState(userId, configuredEmail, { lastPollAt: Date.now() });

      try {
        const qs = new URLSearchParams();
        if (prevState.lastSeenUid > 0) qs.set('sinceUid', String(prevState.lastSeenUid));
        if (prevState.lastFailedCheckAt) qs.set('sinceFailedAt', prevState.lastFailedCheckAt);

        const res = await emailApiFetch(`${API_BASE_URL}/api/email/notifications/check?${qs.toString()}`);
        if (!res.ok || cancelled) return;
        const data = await safeReadJson(res);
        if (!data || data._nonJson || !data.configured || cancelled) return;

        const emailAddr = data.email || configuredEmail;
        const freshState = loadEmailPushState(userId, emailAddr);
        const seenUids = new Set(freshState.notifiedUids.map((u) => Number(u)));
        const seenFailIds = new Set(freshState.notifiedFailedIds.map(String));

        const incomingAll = Array.isArray(data.newMessages) ? data.newMessages : [];
        const unseenIncoming = incomingAll.filter((m) => m?.uid && !seenUids.has(Number(m.uid)));

        const failedAll = Array.isArray(data.failedEmails) ? data.failedEmails : [];
        const unseenFailed = failedAll.filter((f) => f?.id && !seenFailIds.has(String(f.id)));

        const nextLatestUid = Math.max(freshState.lastSeenUid, Number(data.latestUid || 0));
        const nextNotifiedUids = [...freshState.notifiedUids, ...unseenIncoming.map((m) => Number(m.uid))];
        const nextNotifiedFails = [...freshState.notifiedFailedIds, ...unseenFailed.map((f) => String(f.id))];

        saveEmailPushState(userId, emailAddr, {
          lastSeenUid: nextLatestUid,
          lastFailedCheckAt: data.serverTime || new Date().toISOString(),
          notifiedUids: nextNotifiedUids,
          notifiedFailedIds: nextNotifiedFails,
          lastPollAt: Date.now()
        });

        // 1. Notificar correos nuevos recibidos (solo si ya existe línea base previa)
        if (!data.initialized && pushNotifyIncoming && unseenIncoming.length > 0) {
          const payload = buildIncomingEmailNotificationPayload(unseenIncoming, emailAddr);
          if (payload) {
            if (getNotificationPermission() === 'granted') {
              showSystemPushNotification(payload);
            }
            toast(
              `${payload.title}: ${payload.body}`,
              { icon: '📩', duration: 5000 }
            );
          }
          if (typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('email:new-messages', {
              detail: { count: unseenIncoming.length, latestUid: nextLatestUid, unseen: data.unseen }
            }));
          }
        }

        // 2. Notificar correos no enviados (FAILED)
        if (pushNotifyFailed && unseenFailed.length > 0) {
          for (const fail of unseenFailed.slice(0, 2)) {
            const payload = buildFailedEmailNotificationPayload({
              to: fail.to,
              subject: fail.subject,
              error: fail.error,
              historyId: fail.id
            });
            if (getNotificationPermission() === 'granted') {
              showSystemPushNotification(payload);
            }
            toast.error(`${payload.title}: ${fail.subject}`, { duration: 6000 });
          }
          fetchNotificationsRef.current?.();
        }
      } catch {
        // Silencioso en segundo plano para no molestar con errores transitorios de red
      } finally {
        inFlightRef.current = false;
      }
    };

    const bootstrapAndSchedule = async () => {
      clearTimer();
      if (cancelled) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      try {
        const res = await emailApiFetch(`${API_BASE_URL}/api/email/config`);
        if (!res.ok || cancelled) return;
        const cfg = await safeReadJson(res);
        if (!cfg || cfg._nonJson || !cfg.isConfigured || !cfg.email || cancelled) {
          configuredEmail = '';
          return;
        }
        configuredEmail = cfg.email;
        const prefs = cfg.preferences || {};
        pushNotifyIncoming = prefs.pushNotifyIncoming !== false;
        pushNotifyFailed = prefs.pushNotifyFailed !== false;
        const rawInt = prefs.pushCheckIntervalMinutes === undefined || prefs.pushCheckIntervalMinutes === null
          ? 2
          : Number(prefs.pushCheckIntervalMinutes);
        intervalMinutes = [0, 1, 2, 5, 10].includes(rawInt) ? rawInt : 2;

        if (intervalMinutes <= 0 || (!pushNotifyIncoming && !pushNotifyFailed)) {
          return;
        }

        // Inicializar línea base de forma silenciosa tras 4 segundos para no competir con el arranque
        const existingState = loadEmailPushState(userId, configuredEmail);
        if (!existingState.lastFailedCheckAt) {
          saveEmailPushState(userId, configuredEmail, { lastFailedCheckAt: new Date().toISOString() });
        }

        initTimerId = setTimeout(() => {
          initTimerId = null;
          if (!cancelled) runCheck();
        }, 4000);

        timerId = setInterval(() => {
          if (!cancelled) runCheck();
        }, intervalMinutes * 60 * 1000);
      } catch {
        // noop
      }
    };

    bootstrapAndSchedule();

    const handleConfigUpdated = () => {
      bootstrapAndSchedule();
    };
    const handleOnline = () => {
      runCheck();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        runCheck();
      }
    };

    window.addEventListener('email:config-updated', handleConfigUpdated);
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      clearTimer();
      window.removeEventListener('email:config-updated', handleConfigUpdated);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [allowEmail, userId]);

  return null;
};

export default EmailPushWatcher;
