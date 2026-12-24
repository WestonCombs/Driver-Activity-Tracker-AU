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
  })());
});
