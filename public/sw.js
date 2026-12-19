const CACHE_NAME = 'tuktukgo-shell-v2';
const APP_SHELL = [
  '/',
  '/passenger',
  '/driver',
  '/admin',
  '/superadmin',
  '/css/app.css',
  '/manifest.json',
  '/icons/icon-192.svg',
  '/icons/icon-512.svg',
  '/js/api.js',
  '/js/ui.js',
  '/js/offline.js',
  '/js/map.js',
  '/js/auth.js',
  '/js/passenger.js',
  '/js/driver.js',
  '/js/admin.js',
  '/js/superadmin.js',
  '/js/track.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Never cache SSE streams or mutating API endpoints
  if (url.pathname.startsWith('/api/v1/stream')) return;

  // Network-first for API JSON
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request).catch(() =>
        new Response(
          JSON.stringify({
            error: 'You are currently offline. Viewing cached trip & safety information.',
            offline: true,
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );
    return;
  }

  // Stale-while-revalidate / cache fallback for same-origin static assets & pages
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || caches.match('/passenger')))
    );
  }
});
