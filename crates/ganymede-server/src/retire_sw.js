// Served as /sw.js by a server that shows JupyterLab. A browser that has
// the web app's service worker for this origin (`ganymede ui` ran on the
// same port) fetches it as that worker's update. It removes the
// registration. Cache Storage stays: it holds the app's offline downloads,
// which the app's next worker uses.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window' });
      await self.registration.unregister();
      for (const client of windows) {
        // A JupyterLab address the old worker answered with the app: load
        // it from the server. Other tabs stay: they may hold unsaved edits.
        if (/^\/lab(\/|$)/.test(new URL(client.url).pathname)) {
          client.navigate(client.url).catch(() => {});
        }
      }
    })(),
  );
});
