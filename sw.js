/* Ouroboros App — service worker.
 *
 * Lives at the site root (next to index.html) so its scope covers the
 * whole app. Two jobs:
 *  1. Web Push: show the notification the Edge Function sent and
 *     open/focus the app when the notification is tapped. It does NO
 *     network calls of its own for push.
 *  2. Installability + offline shell: a fetch handler (Chrome
 *     requires one for the install prompt) that caches the app shell
 *     and serves it when offline. Only same-origin GET requests are
 *     cached — never Supabase/API calls. Navigations are
 *     network-first so app updates still flow; other assets are
 *     cache-first.
 */

const CACHE = 'ouroboros-app-v2';
const CORE = [
  './',
  'index.html',
  'push.js',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
  'icon-512-maskable.png',
  'apple-touch-icon.png',
  'fonts/InterVariable.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(CORE)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // Network first for pages so updates flow; fall back to cache offline.
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('./', copy)).catch(() => {});
        return res;
      }).catch(() => caches.match('./'))
    );
    return;
  }

  // Other same-origin assets: cache first, then network (and cache it).
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (_e) {
      // Non-JSON payload: treat the raw text as the body.
      data = { body: event.data.text() };
    }
  }

  const title = data.title || 'Ouroboros App';
  const body = data.body || '';
  const url = data.url || './';

  const promise = self.registration.showNotification(title, {
    body,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data: { url },
    tag: 'teamtask', // collapses repeat notifications into one entry
  });
  event.waitUntil(promise);
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || './';

  const promise = self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then((clients) => {
      // Focus an already-open app tab if there is one.
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      // Otherwise open the app at the notification's URL.
      if (self.clients.openWindow) return self.clients.openWindow(url);
      return undefined;
    });
  event.waitUntil(promise);
});
