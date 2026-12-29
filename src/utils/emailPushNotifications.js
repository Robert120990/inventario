const PUSH_STATE_PREFIX = 'inv_email_push_state_v1_';
const MAX_TRACKED_IDS = 80;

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

export const requestPushNotificationPermission = async () => {
  if (!isPushNotificationSupported()) {
    return { supported: false, permission: 'unsupported' };
  }
  try {
    const current = window.Notification.permission;
    if (current === 'granted' || current === 'denied') {
      return { supported: true, permission: current };
    }
    const result = await window.Notification.requestPermission();
    return { supported: true, permission: result || 'default' };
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
    const attSuffix = msg?.hasAttachments ? ' 📎' : '';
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
 * Muestra una notificación push nativa usando el Service Worker (PWA / escritorio / móvil)
 * con respaldo directo a `new Notification(...)` cuando el SW no está activo (p. ej. desarrollo local).
 */
export const showSystemPushNotification = async ({
  title,
  body,
  tag = 'inv-email-push',
  data = { view: 'email', tab: 'inbox' },
  requireInteraction = false,
  renotify = true
} = {}) => {
  if (!title || getNotificationPermission() !== 'granted') {
    return { shown: false, reason: getNotificationPermission() };
  }

  const options = {
    body: sanitizeNotificationText(body, 260),
    icon: '/pwa-icon.svg',
    badge: '/favicon.svg',
    tag,
    renotify,
    requireInteraction: Boolean(requireInteraction),
    data
  };

  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(sanitizeNotificationText(title, 120), options);
        return { shown: true, via: 'service-worker' };
      }
    }
  } catch {
    // Fallback al constructor nativo Notification
  }

  try {
    const notif = new window.Notification(sanitizeNotificationText(title, 120), options);
    notif.onclick = () => {
      try {
        window.focus?.();
      } catch {
        // noop
      }
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('email:notification-click', { detail: data }));
      }
      notif.close?.();
    };
    return { shown: true, via: 'window-notification' };
  } catch {
    return { shown: false, reason: 'error' };
  }
};

/**
 * Dispara notificación push inmediata cuando un correo falla al enviarse y registra el ID
 * para evitar duplicados en el monitor en segundo plano.
 */
export const notifyEmailSendFailed = async ({
  to = '',
  subject = '',
  error = '',
  userId = null,
  email = '',
  historyId = '',
  enabled = true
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
  return showSystemPushNotification(payload);
};

export const notifyEmailConfigUpdated = () => {
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('email:config-updated'));
  }
};
