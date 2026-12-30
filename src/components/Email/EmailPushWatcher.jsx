import React, { useEffect, useRef } from 'react';
import { toast } from 'react-hot-toast';
import { useInventory } from '../../context/InventoryContext';
import { emailApiFetch, safeReadJson } from '../../utils/emailSettingsUtils';
import {
  getDesktopNotificationsEnabled,
  getNotificationPermission,
  loadEmailPushState,
  saveEmailPushState,
  buildIncomingEmailNotificationPayload,
  buildFailedEmailNotificationPayload,
  showSystemPushNotification,
  playEmailNotificationSound,
  updateUnreadDesktopBadge
} from '../../utils/emailPushNotifications';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

/**
 * Monitor global ligero de correo en segundo plano:
 * - Detecta nuevos correos recibidos en INBOX y envíos fallidos (no enviados)
 * - Emite notificaciones nativas de Escritorio (Windows/macOS) y Push en móvil/PWA + sonido + badge de pestaña/barra de tareas
 * - Escucha clics en notificaciones para abrir directamente Correo Corporativo (Bandeja o Historial)
 */
const EmailPushWatcher = ({ onOpenEmail }) => {
  const { currentUser, canView, fetchNotifications } = useInventory();
  const onOpenEmailRef = useRef(onOpenEmail);
  const fetchNotificationsRef = useRef(fetchNotifications);

  useEffect(() => {
    onOpenEmailRef.current = onOpenEmail;
  }, [onOpenEmail]);

  useEffect(() => {
    fetchNotificationsRef.current = fetchNotifications;
  }, [fetchNotifications]);

  // Escuchar clics desde notificaciones de Escritorio (window.Notification) y Service Worker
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

    // Soporte deep-link si la PWA fue abierta desde una notificación cerrada (/?view=email&tab=...&uid=...)
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('view') === 'email') {
        const tabParam = params.get('tab') === 'history' ? 'history' : 'inbox';
        const parsedUid = Number.parseInt(String(params.get('uid') || ''), 10);
        const safeUid = Number.isInteger(parsedUid) && parsedUid > 0 ? parsedUid : null;
        handleOpenPayload({ view: 'email', tab: tabParam, uid: safeUid });
        params.delete('view');
        params.delete('tab');
        params.delete('uid');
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
    if (!allowEmail) {
      updateUnreadDesktopBadge(0);
      return undefined;
    }

    let cancelled = false;
    let inFlight = false;
    let scheduleSeq = 0;
    let timerId = null;
    let initTimerId = null;
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let intervalMinutes = 1;
    let configuredEmail = '';
    let pushNotifyIncoming = true;
    let pushNotifyFailed = true;
    let pushSoundEnabled = true;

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

    const runCheck = async ({ force = false } = {}) => {
      if (cancelled || inFlight || abortController?.signal?.aborted) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (!configuredEmail) return;
      if (!force && intervalMinutes <= 0) return;
      if (!pushNotifyIncoming && !pushNotifyFailed) return;

      const prevState = loadEmailPushState(userId, configuredEmail);
      // Deduplicación ligera entre pestañas (12 s); omitida si el usuario solicitó verificación manual
      if (!force && prevState.lastPollAt && (Date.now() - prevState.lastPollAt) < 12 * 1000) {
        return;
      }

      inFlight = true;
      saveEmailPushState(userId, configuredEmail, { lastPollAt: Date.now() });

      try {
        const qs = new URLSearchParams();
        if (prevState.lastSeenUid > 0) qs.set('sinceUid', String(prevState.lastSeenUid));
        if (prevState.lastFailedCheckAt) qs.set('sinceFailedAt', prevState.lastFailedCheckAt);

        const res = await emailApiFetch(
          `${API_BASE_URL}/api/email/notifications/check?${qs.toString()}`,
          { ...(abortController ? { signal: abortController.signal } : {}) }
        );
        if (!res.ok || cancelled || abortController?.signal?.aborted) return;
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

        if (typeof data.unseen === 'number') {
          updateUnreadDesktopBadge(data.unseen);
        }

        const desktopEnabled = getDesktopNotificationsEnabled();

        // 1. Notificar correos nuevos recibidos (escritorio + sonido + toast interactivo)
        if (!data.initialized && pushNotifyIncoming && unseenIncoming.length > 0) {
          const payload = buildIncomingEmailNotificationPayload(unseenIncoming, emailAddr);
          if (payload) {
            if (getNotificationPermission() === 'granted' && desktopEnabled) {
              showSystemPushNotification({
                ...payload,
                playSound: pushSoundEnabled,
                soundKind: 'incoming'
              });
            } else if (pushSoundEnabled) {
              playEmailNotificationSound('incoming');
            }

            toast((t) => (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', maxWidth: '340px' }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 700, fontSize: '0.82rem' }}>{payload.title}</div>
                  <div style={{ fontSize: '0.76rem', opacity: 0.85, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {payload.body}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    toast.dismiss(t.id);
                    onOpenEmailRef.current?.({
                      tab: 'inbox',
                      uid: payload.data?.uid || null,
                      ts: Date.now()
                    });
                  }}
                  style={{ padding: '0.24rem 0.55rem', fontSize: '0.74rem', minHeight: '28px', flexShrink: 0 }}
                >
                  Abrir
                </button>
              </div>
            ), { icon: '📩', duration: 7000 });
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
            if (getNotificationPermission() === 'granted' && desktopEnabled) {
              showSystemPushNotification({
                ...payload,
                playSound: pushSoundEnabled,
                soundKind: 'failed'
              });
            } else if (pushSoundEnabled) {
              playEmailNotificationSound('failed');
            }
            toast.error(`${payload.title}: ${fail.subject}`, { duration: 7000 });
          }
          fetchNotificationsRef.current?.();
        }
      } catch {
        // Silencioso en segundo plano para no molestar con errores transitorios de red o abort
      } finally {
        inFlight = false;
      }
    };

    const bootstrapAndSchedule = async ({ forceImmediate = false } = {}) => {
      const mySeq = ++scheduleSeq;
      clearTimer();
      if (cancelled || abortController?.signal?.aborted) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      try {
        const res = await emailApiFetch(
          `${API_BASE_URL}/api/email/config`,
          { ...(abortController ? { signal: abortController.signal } : {}) }
        );
        if (!res.ok || cancelled || abortController?.signal?.aborted || mySeq !== scheduleSeq) return;
        const cfg = await safeReadJson(res);
        if (!cfg || cfg._nonJson || !cfg.isConfigured || !cfg.email || cancelled || mySeq !== scheduleSeq) {
          configuredEmail = '';
          updateUnreadDesktopBadge(0);
          return;
        }
        configuredEmail = cfg.email;
        const prefs = cfg.preferences || {};
        pushNotifyIncoming = prefs.pushNotifyIncoming !== false;
        pushNotifyFailed = prefs.pushNotifyFailed !== false;
        pushSoundEnabled = prefs.pushSoundEnabled !== false;
        const rawInt = prefs.pushCheckIntervalMinutes === undefined || prefs.pushCheckIntervalMinutes === null
          ? 1
          : Number(prefs.pushCheckIntervalMinutes);
        intervalMinutes = [0, 0.5, 1, 2, 5, 10].includes(rawInt) ? rawInt : 1;

        if (intervalMinutes <= 0 || (!pushNotifyIncoming && !pushNotifyFailed)) {
          return;
        }

        const existingState = loadEmailPushState(userId, configuredEmail);
        if (!existingState.lastFailedCheckAt) {
          saveEmailPushState(userId, configuredEmail, { lastFailedCheckAt: new Date().toISOString() });
        }

        clearTimer();
        initTimerId = setTimeout(() => {
          initTimerId = null;
          if (!cancelled && mySeq === scheduleSeq) runCheck({ force: forceImmediate });
        }, forceImmediate ? 250 : 2000);

        timerId = setInterval(() => {
          if (!cancelled && mySeq === scheduleSeq) runCheck();
        }, Math.max(30 * 1000, Math.round(intervalMinutes * 60 * 1000)));
      } catch {
        // noop
      }
    };

    bootstrapAndSchedule();

    const handleConfigUpdated = () => {
      bootstrapAndSchedule({ forceImmediate: true });
    };
    const handleForceCheck = () => {
      if (!configuredEmail) {
        bootstrapAndSchedule({ forceImmediate: true });
      } else {
        runCheck({ force: true });
      }
    };
    const handleOnline = () => {
      runCheck({ force: true });
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        runCheck();
      }
    };

    window.addEventListener('email:config-updated', handleConfigUpdated);
    window.addEventListener('email:force-check', handleForceCheck);
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      scheduleSeq += 1;
      abortController?.abort();
      clearTimer();
      updateUnreadDesktopBadge(0);
      window.removeEventListener('email:config-updated', handleConfigUpdated);
      window.removeEventListener('email:force-check', handleForceCheck);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [allowEmail, userId]);

  return null;
};

export default EmailPushWatcher;
