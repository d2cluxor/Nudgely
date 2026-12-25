/* global self, caches */
/* Nudgely service worker (BUILD-PLAN B10): shows team-inbox push notifications, opens the chat
 * on tap, and shows a small offline page when the network is gone. It caches nothing else: the
 * app is live data behind a sign-in. */
const OFFLINE_CACHE = 'nudgely-offline-v1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(OFFLINE_CACHE)
      .then((c) => c.addAll([OFFLINE_URL, '/icons/icon-192.png']))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('nudgely-') && k !== OFFLINE_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

// Only page loads, only when the network fails.
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE_URL)));
});

const sameOriginPath = (url) => {
  try {
    const u = new URL(url, self.location.origin);
    return u.origin === self.location.origin ? u.pathname + u.search : '/workspaces';
  } catch {
    return '/workspaces';
  }
};

self.addEventListener('push', (event) => {
  const data = (() => {
    try {
      return event.data ? event.data.json() : {};
    } catch {
      return {};
    }
  })();
  const title = typeof data.title === 'string' ? data.title.slice(0, 100) : 'Nudgely';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === 'string' ? data.body.slice(0, 200) : 'You have a new message.',
      tag: typeof data.tag === 'string' ? data.tag.slice(0, 64) : undefined,
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      data: { url: sameOriginPath(data.url || '/workspaces') },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = sameOriginPath(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin && 'focus' in w) {
          return w.focus().then((f) => (f && 'navigate' in f ? f.navigate(path) : f));
        }
      }
      return self.clients.openWindow(path);
    }),
  );
});

// The browser rotated the subscription: tell the server (the page re-saves it on next visit too).
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window' })
      .then((wins) => wins.forEach((w) => w.postMessage({ type: 'push-subscription-changed' }))),
  );
});
