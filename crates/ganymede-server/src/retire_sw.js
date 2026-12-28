// Served as /sw.js by a server that shows JupyterLab. A browser that has
// the web app's service worker for this origin (`ganymede ui` ran on the
// same port) fetches it as that worker's update. It removes the
// registration, and reloads no tab: one showing JupyterLab may hold
// unsaved edits, and one showing the app reloads itself when a new worker
// takes over. Cache Storage stays: it holds the app's offline downloads,
// which the app's next worker uses.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => {
  event.waitUntil(self.registration.unregister());
});
