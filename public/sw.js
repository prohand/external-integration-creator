// -----------------------------------------------------------------------------
// Service worker: only the notifications of the app (Web Push). Nothing is kept
// offline: the pages and their code are always read from the server.
// -----------------------------------------------------------------------------

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(String(message.title || 'External Integration Studio'), {
      body: String(message.body || ''),
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      tag: message.tag || undefined,
      data: { url: typeof message.url === 'string' ? message.url : '' },
    }),
  );
});

// A click opens the app on the page the notification is about (a « #/… » page only).
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const hash = /^#\/[\w\-/.%]*$/.test(event.notification.data?.url ?? '') ? event.notification.data.url : '';
  const target = new URL(hash, self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => w.url.startsWith(self.registration.scope));
      if (open) return open.navigate(target).then((w) => (w ?? open).focus()).catch(() => open.focus());
      return self.clients.openWindow(target);
    }),
  );
});
