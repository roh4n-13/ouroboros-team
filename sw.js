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

/* Bumped v5 -> v6 with the My Work log (2026-12-10): the new
   index.html must replace the cached shell on installed phones.
   Bumped v6 -> v7 with leave (no balance), geofenced check-out and
   the unified Inbox approvals (2026-12-10). */
const CACHE = 'ouroboros-app-v57';
const CORE = [
  './',
  'index.html',
  'push.js',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
  'icon-512-maskable.png',
  'apple-touch-icon.png',
  'logo-transparent.png',
  'fonts/InterVariable.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(CORE)).catch(() => {})
  );
  /* Silent background auto-update (Rohan, 21 Dec 2026): a new
     version activates by itself, no "Update now" popup and no
     tap. The already-open page keeps running the version it
     loaded with; index.html reloads quietly only at a safe
     moment (just after opening before any touch, on return
     from background with no sheet open, or next app open), so
     nobody is switched mid-task. */
  self.skipWaiting();
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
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
    // Cache first so the app opens instantly like a native app — no
    // blank/reload flash. Fresh HTML is fetched in the background and
    // cached for next open, so updates apply silently on next open
    // with no popup and no tap.
    event.respondWith(
      caches.match('./').then((cached) => {
        const network = fetch(req).then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('./', copy)).catch(() => {});
          return res;
        }).catch(() => cached);
        return cached || network;
      })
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
    renotify: true, // a new one still buzzes + sounds instead of silently replacing
    requireInteraction: true, // stays on screen until the user dismisses it
    vibrate: [200, 100, 200, 100, 200],
  });
  event.waitUntil(promise);
});

/* The VAPID public key (public by design — same value as push.js).
   Needed to re-subscribe when the browser rotates the endpoint. */
const VAPID_PUBLIC_KEY = 'BIVVDKPXmanAHe1__oiioRJ2GwqGOcYJdv5PXVaxp3KDkLl4okOi-nza-ZeKB_depUuweSUmQ89EcHWP9B4Z8kg';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

self.addEventListener('pushsubscriptionchange', (event) => {
  // The browser rotated the endpoint: re-subscribe so push keeps
  // working. The app re-saves the new endpoint on next sign-in
  // (push.js syncSubscription) or at once if it is open.
  event.waitUntil(
    (async () => {
      try {
        const sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
        });
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        clients.forEach((client) => {
          try { client.postMessage({ type: 'pushsubscriptionchange', endpoint: sub.endpoint }); } catch (_e) {}
        });
      } catch (_e) {
        // Re-subscribe failed (e.g. permission revoked) — nothing to do.
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Only open same-origin URLs (a forged notification payload must
  // never send the user to an external site). Fall back to './'.
  let url = './';
  try {
    const raw = event.notification.data && event.notification.data.url;
    if (typeof raw === 'string' && raw) {
      const parsed = new URL(raw, self.location.href);
      if (parsed.origin === self.location.origin) url = parsed.href;
    }
  } catch (_e) { /* malformed URL — keep './' */ }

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
