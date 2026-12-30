const PUSH_STATE_PREFIX = 'inv_email_push_state_v1_';
const DESKTOP_ENABLED_KEY = 'inv_desktop_notifications_enabled';
const MAX_TRACKED_IDS = 80;
const DESKTOP_ICON_URL = '/pwa-icon-192.png';

const sanitizeNotificationText = (value, maxLen = 180) => String(value ?? '')
  .replace(/[\r\n\t]+/g, ' ')
  .replace(/<[^>]+>/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, maxLen);

export const isPushNotificationSupported = () => (
  typeof window !== 'undefined' && typeof window.Notification !== 'undefined'
);

export const getNotificationPermission = () => {
  if (!isPushNotificationSupported()) return 'unsupported';
  try {
    return window.Notification.permission || 'default';
  } catch {
    return 'unsupported';
  }
};

export const getDesktopNotificationsEnabled = () => {
  if (typeof localStorage === 'undefined') return true;
  try {
    const raw = localStorage.getItem(DESKTOP_ENABLED_KEY);
    if (raw === null) return true;
    return raw !== 'false' && raw !== '0';
  } catch {
    return true;
  }
};

export const setDesktopNotificationsEnabled = (enabled) => {
  const next = Boolean(enabled);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(DESKTOP_ENABLED_KEY, next ? 'true' : 'false');
    } catch {
      // noop
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('email:push-permission-changed', {
      detail: { permission: getNotificationPermission(), enabled: next }
    }));
  }
  return next;
};

export const requestPushNotificationPermission = async () => {
  if (!isPushNotificationSupported()) {
    return { supported: false, permission: 'unsupported' };
  }
  try {
    const current = window.Notification.permission;
    if (current === 'granted') {
      setDesktopNotificationsEnabled(true);
      return { supported: true, permission: current };
    }
    if (current === 'denied') {
      return { supported: true, permission: current };
    }
    const result = await window.Notification.requestPermission();
    const resolved = result || 'default';
    if (resolved === 'granted') {
      setDesktopNotificationsEnabled(true);
    } else if (typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('email:push-permission-changed', { detail: { permission: resolved } }));
    }
    return { supported: true, permission: resolved };
  } catch {
    return { supported: true, permission: getNotificationPermission() };
  }
};

const buildPushStateKey = (userId, email = '') => (
  `${PUSH_STATE_PREFIX}${userId || 'anon'}_${String(email || '').trim().toLowerCase()}`
);

export const loadEmailPushState = (userId, email = '') => {
  const empty = {
    lastSeenUid: 0,
    lastFailedCheckAt: '',
    notifiedUids: [],
    notifiedFailedIds: [],
    lastPollAt: 0
  };
  if (typeof localStorage === 'undefined') return empty;
  try {
    const raw = localStorage.getItem(buildPushStateKey(userId, email));
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      lastSeenUid: Math.max(0, Number(parsed.lastSeenUid || 0)),
      lastFailedCheckAt: String(parsed.lastFailedCheckAt || ''),
      notifiedUids: Array.isArray(parsed.notifiedUids) ? parsed.notifiedUids.slice(-MAX_TRACKED_IDS) : [],
      notifiedFailedIds: Array.isArray(parsed.notifiedFailedIds) ? parsed.notifiedFailedIds.slice(-MAX_TRACKED_IDS) : [],
      lastPollAt: Number(parsed.lastPollAt || 0)
    };
  } catch {
    return empty;
  }
};

export const saveEmailPushState = (userId, email = '', patch = {}) => {
  if (typeof localStorage === 'undefined') return null;
  try {
    const prev = loadEmailPushState(userId, email);
    const next = {
      ...prev,
      ...patch,
      notifiedUids: Array.isArray(patch.notifiedUids ?? prev.notifiedUids)
        ? Array.from(new Set(patch.notifiedUids ?? prev.notifiedUids)).slice(-MAX_TRACKED_IDS)
        : [],
      notifiedFailedIds: Array.isArray(patch.notifiedFailedIds ?? prev.notifiedFailedIds)
        ? Array.from(new Set(patch.notifiedFailedIds ?? prev.notifiedFailedIds)).slice(-MAX_TRACKED_IDS)
        : []
    };
    localStorage.setItem(buildPushStateKey(userId, email), JSON.stringify(next));
    return next;
  } catch {
    return null;
  }
};

export const buildIncomingEmailNotificationPayload = (messages = [], mailboxEmail = '') => {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [];
  if (list.length === 0) return null;

  if (list.length === 1) {
    const msg = list[0];
    const sender = sanitizeNotificationText(msg?.from?.name || msg?.from?.address || 'Nuevo remitente', 80);
    const subject = sanitizeNotificationText(msg?.subject || '(Sin asunto)', 130);
    const attSuffix = msg?.hasAttachments ? ' (con adjunto)' : '';
    return {
      title: `Nuevo correo de ${sender}`,
      body: `${subject}${attSuffix}`,
      tag: `inv-email-in-${msg.uid || Date.now()}`,
      requireInteraction: false,
      data: {
        view: 'email',
        tab: 'inbox',
        uid: msg.uid || null
      }
    };
  }

  const latest = list[0];
  const latestSender = sanitizeNotificationText(latest?.from?.name || latest?.from?.address || 'Remitente', 60);
  const latestSubj = sanitizeNotificationText(latest?.subject || '(Sin asunto)', 90);
  const boxLabel = sanitizeNotificationText(mailboxEmail || 'Bandeja de entrada', 70);
  return {
    title: `${list.length} correos nuevos en ${boxLabel}`,
    body: `Último de ${latestSender}: ${latestSubj}`,
    tag: `inv-email-in-batch-${latest?.uid || Date.now()}`,
    requireInteraction: false,
    data: {
      view: 'email',
      tab: 'inbox',
      uid: latest?.uid || null
    }
  };
};

export const buildFailedEmailNotificationPayload = ({ to = '', subject = '', error = '', historyId = '' } = {}) => {
  const cleanTo = sanitizeNotificationText(to || 'destinatario', 90);
  const cleanSubject = sanitizeNotificationText(subject || '(Sin asunto)', 100);
  const cleanError = sanitizeNotificationText(error || 'Error de envío SMTP o conexión.', 140);
  return {
    title: 'Correo no enviado',
    body: `Para: ${cleanTo} · "${cleanSubject}" — ${cleanError}`,
    tag: `inv-email-fail-${historyId || `${cleanTo}-${cleanSubject}`.slice(0, 40)}`,
    requireInteraction: true,
    data: {
      view: 'email',
      tab: 'history',
      historyId: historyId || null
    }
  };
};

/**
 * Reproduce un aviso sonoro discreto con Web Audio API (sin archivos MP3 externos).
 */
export const playEmailNotificationSound = (kind = 'incoming') => {
  if (typeof window === 'undefined') return false;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return false;
  try {
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      ctx.resume().catch?.(() => {});
    }
    const now = ctx.currentTime;
    const notes = kind === 'failed'
      ? [{ freq: 392, start: 0, dur: 0.14 }, { freq: 311, start: 0.16, dur: 0.2 }]
      : [{ freq: 659.25, start: 0, dur: 0.11 }, { freq: 880, start: 0.12, dur: 0.16 }];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === 'failed' ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(0.08, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
    setTimeout(() => {
      try {
        if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
          ctx.close().catch?.(() => {});
        }
      } catch { /* noop */ }
    }, 700);
    return true;
  } catch {
    return false;
  }
};

/**
 * Actualiza el contador de correos no leídos en el título de la pestaña y el badge de barra de tareas (Windows/macOS/PWA).
 */
export const updateUnreadDesktopBadge = (count = 0) => {
  const n = Math.max(0, Number.parseInt(String(count || 0), 10) || 0);
  if (typeof document !== 'undefined') {
    const cleanBase = String(document.title || 'Inventario').replace(/^\(\d+\)\s*/, '').trim() || 'Inventario';
    document.title = n > 0 ? `(${n}) ${cleanBase}` : cleanBase;
  }
  if (typeof navigator !== 'undefined') {
    try {
      if (n > 0 && typeof navigator.setAppBadge === 'function') {
        navigator.setAppBadge(n).catch?.(() => {});
      } else if (n === 0 && typeof navigator.clearAppBadge === 'function') {
        navigator.clearAppBadge().catch?.(() => {});
      }
    } catch {
      // noop
    }
  }
};

/**
 * Emite una notificación nativa de Escritorio (Windows 10/11 Action Center, macOS Notification Center)
 * y Push en móviles/PWA:
 * - En escritorio usa directamente `new window.Notification(...)` con icono PNG 192x192 para entrega inmediata sin depender de SW inactivo.
 * - En móviles/Android Chrome (donde el constructor está restringido) o cuando no existe constructor, recurre automáticamente a `ServiceWorkerRegistration.showNotification(...)`.
 */
export const showSystemPushNotification = async ({
  title,
  body,
  tag = 'inv-email-push',
  data = { view: 'email', tab: 'inbox' },
  requireInteraction = false,
  renotify = true,
  playSound = false,
  soundKind = 'incoming'
} = {}) => {
  if (!title) return { shown: false, reason: 'empty' };

  if (playSound) {
    playEmailNotificationSound(soundKind);
  }

  const perm = getNotificationPermission();
  if (perm !== 'granted') {
    return { shown: false, reason: perm };
  }

  const cleanTitle = sanitizeNotificationText(title, 120);
  const cleanBody = sanitizeNotificationText(body, 260);
  const cleanTag = String(tag || '').trim() || 'inv-email-push';
  const desktopOptions = {
    body: cleanBody,
    icon: DESKTOP_ICON_URL,
    badge: DESKTOP_ICON_URL,
    tag: cleanTag,
    renotify: Boolean(renotify),
    requireInteraction: Boolean(requireInteraction),
    silent: false,
    data
  };

  // 1. Notificación nativa de escritorio directa (Windows/macOS/Linux Chrome, Edge, Firefox, Safari)
  if (typeof window !== 'undefined' && typeof window.Notification === 'function') {
    try {
      const notif = new window.Notification(cleanTitle, desktopOptions);
      notif.onclick = () => {
        try { window.focus?.(); } catch { /* noop */ }
        if (typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('email:notification-click', { detail: data }));
        }
        try { notif.close?.(); } catch { /* noop */ }
      };
      return { shown: true, via: 'desktop-notification' };
    } catch {
      // En Android Chrome / PWA móvil `new Notification()` lanza TypeError -> continuar con Service Worker
    }
  }

  // 2. Respaldo / canal móvil PWA mediante Service Worker activo
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(cleanTitle, desktopOptions);
        return { shown: true, via: 'service-worker' };
      }
    }
  } catch {
    // noop
  }

  return { shown: false, reason: 'error' };
};

/**
 * Dispara notificación de escritorio inmediata cuando un correo falla al enviarse y registra el ID
 * para evitar duplicados en el monitor en segundo plano.
 */
export const notifyEmailSendFailed = async ({
  to = '',
  subject = '',
  error = '',
  userId = null,
  email = '',
  historyId = '',
  enabled = true,
  playSound = true
} = {}) => {
  if (!enabled) return { shown: false, reason: 'disabled' };
  if (userId && historyId) {
    const prev = loadEmailPushState(userId, email);
    saveEmailPushState(userId, email, {
      notifiedFailedIds: [...prev.notifiedFailedIds, String(historyId)],
      lastFailedCheckAt: new Date().toISOString()
    });
  }
  const payload = buildFailedEmailNotificationPayload({ to, subject, error, historyId });
  return showSystemPushNotification({ ...payload, playSound, soundKind: 'failed' });
};

export const notifyEmailConfigUpdated = () => {
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('email:config-updated'));
  }
};

export const triggerManualEmailPushCheck = () => {
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('email:force-check'));
  }
};
