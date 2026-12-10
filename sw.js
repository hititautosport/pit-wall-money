// Faux Pilot service worker: shows alerts and sets the red badge on the home screen icon.
// It doesn't cache pages, so the app is always the latest version.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch (_) { d = { title: 'Faux Pilot', body: e.data ? e.data.text() : '' }; }
  const jobs = [self.registration.showNotification(d.title || 'Faux Pilot', { body: d.body || '', icon: 'icon-192.png', tag: 'faux-pilot', data: { url: d.url || './' } })];
  // badge 0 means the badge is switched off in Settings → Notifications
  if (self.navigator && self.navigator.setAppBadge) jobs.push((d.badge === 0 ? self.navigator.clearAppBadge() : self.navigator.setAppBadge(d.badge || 1)).catch(() => {}));
  e.waitUntil(Promise.all(jobs));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow((e.notification.data && e.notification.data.url) || './');
  }));
});
