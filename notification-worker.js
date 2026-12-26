self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let data;
    try { data = event.data?.json(); } catch { return; }
    const bodies = {requests: 'A new job request is available.', messages: 'There is new activity in a job conversation.'};
    if (!data || !Number.isFinite(data.expires) || data.expires <= Date.now() || !Object.hasOwn(bodies, data.type) || typeof data.tag !== 'string' ||
        !/^dispatch-(requests|messages):[0-9a-f-]{36}$/i.test(data.tag) || !data.tag.startsWith('dispatch-' + data.type + ':')) return;
    await self.registration.showNotification('AU Dispatch Hub', {icon: "icons/hub-192.png", body: bodies[data.type], tag: data.tag});
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const scope = new URL(self.registration.scope);
    const index = new URL('index.html', scope);
    const app = windows.find(window => {
      const location = new URL(window.url);
      return location.origin === scope.origin &&
        (location.pathname === scope.pathname || location.pathname === index.pathname);
    });
    if (app) await app.focus();
    else if (self.clients.openWindow) await self.clients.openWindow(index.href);
  })());
});
