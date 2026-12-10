const CACHE_NAME = 'inventario-shell-v5-ondemand';
const APP_SHELL = ['/', '/index.html', '/manifest.webmanifest', '/favicon.svg', '/pwa-icon.svg'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key)))
    )
  );
  self.clients.claim();
});

self.addEventListener('message', event => {
  if (!event.data) return;

  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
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
            if (res && res.ok) {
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
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // version.json: Network-Only (nunca cachear para detectar nuevas versiones de inmediato)
  if (url.pathname === '/version.json') {
    event.respondWith(fetch(request, { cache: 'no-store' }));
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
        .catch(() => caches.match('/changelog.json'))
    );
    return;
  }

  // Navegación HTML: Network-first con fallback a caché de index.html para soporte offline OnDemand
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request).then(cached => cached || caches.match('/index.html')))
    );
    return;
  }

  // Chunks JS y hojas CSS: Network-first con fallback exacto al asset cacheado
  if (url.pathname.endsWith('.js') || url.pathname.endsWith('.css')) {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Imágenes, fuentes e iconos: Cache-first con actualización en caché
  event.respondWith(
    caches.match(request).then(cached => cached || fetch(request).then(response => {
      if (response.ok) {
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
      }
      return response;
    }))
  );
});
