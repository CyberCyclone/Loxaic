/*
 * The web app's service worker: it shows a push notification and remembers which
 * thread a tap was about.
 *
 * Deliberately not a caching layer. This is the web app the server serves
 * same-origin, its bundles are content-hashed and already immutable, and an
 * offline shell here would be a second cache with its own invalidation rules to
 * get wrong. The only reason this file exists is that a browser will not deliver
 * a push to a page: it delivers it to a worker, which is what `pushManager`
 * subscribes to.
 *
 * Kept at the site root (`/sw.js`) because that is the widest scope a worker can
 * claim, and therefore the only one that receives a push sent for the app's
 * origin. The server serves it with `Cache-Control: no-cache` — a stale worker
 * outlives every deploy otherwise.
 */

/* global self */

/** The tapped notification's thread, until the app takes it. */
let pendingTap = null;

self.addEventListener('install', () => {
  // Not waiting on clients: a worker that waits for the old one to close never
  // takes over until every tab is shut, which on a phone is never.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    // A payload that is not JSON still deserves a notification; it just cannot
    // open anything.
    payload = { title: 'Loxaic', body: event.data ? event.data.text() : '' };
  }
  const conversationId = payload.data && payload.data.conversationId ? payload.data.conversationId : null;
  event.waitUntil(
    self.registration.showNotification(payload.title || 'Loxaic', {
      body: payload.body || '',
      // The tag collapses two notifications about the same thread and the same
      // event into one, rather than stacking a second over a first nobody read.
      tag: payload.tag || `loxaic:${conversationId || 'any'}`,
      data: { conversationId },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  const conversationId = event.notification.data && event.notification.data.conversationId;
  event.notification.close();
  if (!conversationId) return;
  // Kept whether or not a tab is open, so the two paths are the same one: a tab
  // that is already open takes it from a message, and one that is about to open
  // takes it when it loads. Both ask the worker, so there is one copy of it.
  pendingTap = conversationId;
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) client.postMessage({ type: 'loxaic-tap', conversationId });
      // Nothing open: open the app. It asks for the id when it loads.
      if (clients.length === 0) await self.clients.openWindow('/');
    })(),
  );
});

/*
 * The id of a tapped notification is kept here, in the worker, rather than in the
 * app's storage: the worker is the one thing that outlives a closed tab, which is
 * what makes a cold start work. The app asks for it on load and on focus, and
 * takes it exactly once.
 */
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'loxaic-take-tap') return;
  event.ports?.[0]?.postMessage({ conversationId: pendingTap });
  pendingTap = null;
});
