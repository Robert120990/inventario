const CACHE_NAME = 'inventario-shell-v5-ondemand';
const APP_SHELL = ['/', '/index.html', '/manifest.webmanifest', '/favicon.svg', '/pwa-icon.svg', '/pwa-icon-192.png'];

const isValidStaticAssetResponse = (pathname, response) => {
  if (!response || !response.ok) return false;
  const ct = String(response.headers.get('content-type') || '').toLowerCase();
  if ((pathname.endsWith('.js') || pathname.endsWith('.mjs')) && ct.includes('text/html')) {
    return false;
  }
  if (pathname.endsWith('.css') && ct.includes('text/html')) {
    return false;
  }
  return true;
};

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (!event.data) return;

  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (event.data.type === 'CLEAR_RUNTIME_CACHE') {
    event.waitUntil(
      caches.delete(CACHE_NAME).then(() =>
        caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL).catch(() => {}))
      )
    );
    return;
  }

  if (event.data.type === 'CACHE_ACTIVE_ASSETS' && Array.isArray(event.data.urls)) {
    event.waitUntil(
      caches.open(CACHE_NAME).then(cache =>
        Promise.allSettled(
          event.data.urls.map(async rawUrl => {
            if (!rawUrl || typeof rawUrl !== 'string') return;
            const parsed = new URL(rawUrl, self.location.origin);
            if (
              parsed.origin !== self.location.origin ||
              parsed.pathname.startsWith('/api/') ||
              parsed.pathname === '/version.json'
            ) {
              return;
            }
            parsed.hash = '';
            const normalizedUrl = parsed.href;
            const cached = await cache.match(normalizedUrl);
            if (cached) return;
            const res = await fetch(normalizedUrl);
            if (isValidStaticAssetResponse(parsed.pathname, res)) {
              await cache.put(normalizedUrl, res);
            }
          })
        )
      )
    );
  }
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url || !request.url.startsWith('http')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // version.json: Network-Only (nunca cachear para detectar nuevas versiones de inmediato)
  if (url.pathname === '/version.json') {
    event.respondWith(
      fetch(request, { cache: 'no-store' }).catch(() =>
        new Response(JSON.stringify({ offline: true }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    );
    return;
  }

  // changelog.json: Network-First con fallback a caché normalizado para modo offline
  if (url.pathname === '/changelog.json') {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put('/changelog.json', clone));
          }
          return response;
        })
        .catch(() => caches.match('/changelog.json').then(cached => cached || new Response('[]', {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        })))
    );
    return;
  }

  // Navegación HTML: Network-first con caché normalizado en /index.html para evitar contaminación por query params (ej. ?_reload=...)
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put('/index.html', clone)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match('/index.html').then(cached => cached || new Response('Sin conexión', { status: 503 })))
    );
    return;
  }

  // Chunks JS y hojas CSS: Network-first con validación MIME anti-HTML fallback y respaldo al asset cacheado
  if (url.pathname.endsWith('.js') || url.pathname.endsWith('.mjs') || url.pathname.endsWith('.css')) {
    event.respondWith(
      fetch(request)
        .then(async response => {
          if (isValidStaticAssetResponse(url.pathname, response)) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
            return response;
          }
          const cached = await caches.match(request);
          if (cached) return cached;
          return new Response('', { status: 503, statusText: 'Invalid static asset response' });
        })
        .catch(async () => {
          const cached = await caches.match(request);
          return cached || new Response('', { status: 503, statusText: 'Offline asset unavailable' });
        })
    );
    return;
  }

  // Imágenes, fuentes e iconos: Stale-While-Revalidate con respaldo seguro sin conexión
  event.respondWith(
    caches.match(request).then(cached => {
      const networkPromise = fetch(request)
        .then(response => {
          if (response && response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(request, clone)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached || new Response('', { status: 503 }));
      return cached || networkPromise;
    })
  );
});

// Soporte de notificaciones push del sistema (correo recibido y correo no enviado)
const sanitizeSameOriginAssetPath = (rawPath, fallback = '/pwa-icon-192.png') => {
  const str = String(rawPath || '').trim();
  if (str.startsWith('/') && !str.startsWith('//') && !str.includes('..')) {
    return str;
  }
  return fallback;
};

self.addEventListener('push', event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    try {
      payload = { body: event.data ? event.data.text() : '' };
    } catch {
      payload = {};
    }
  }
  const title = String(payload.title || 'Correo Corporativo — Inventario').slice(0, 120);
  const rawTag = String(payload.tag || '').trim();
  const options = {
    body: String(payload.body || 'Tienes una actualización en tu correo corporativo.').slice(0, 260),
    icon: sanitizeSameOriginAssetPath(payload.icon, '/pwa-icon-192.png'),
    badge: sanitizeSameOriginAssetPath(payload.badge, '/pwa-icon-192.png'),
    tag: rawTag || 'inventario-email-push',
    renotify: Boolean(payload.renotify),
    requireInteraction: Boolean(payload.requireInteraction),
    data: payload.data && typeof payload.data === 'object' ? payload.data : { view: 'email', tab: 'inbox' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const rawPayload = event.notification && event.notification.data && typeof event.notification.data === 'object'
    ? event.notification.data
    : { view: 'email', tab: 'inbox' };
  const safeTab = rawPayload.tab === 'history' ? 'history' : 'inbox';
  const parsedUid = Number.parseInt(String(rawPayload.uid || ''), 10);
  const safeUid = Number.isInteger(parsedUid) && parsedUid > 0 ? parsedUid : null;
  const payload = { view: 'email', tab: safeTab, uid: safeUid };

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if (client && 'focus' in client) {
          client.postMessage({
            type: 'EMAIL_NOTIFICATION_CLICK',
            payload
          });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        const uidParam = safeUid ? `&uid=${safeUid}` : '';
        return self.clients.openWindow(`/?view=email&tab=${safeTab}${uidParam}`);
      }
      return undefined;
    })
  );
});
