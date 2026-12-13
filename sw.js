const CACHE = 'agenda-shell-v21';
const SHELL = ['./', './index.html', './style.css', './study-history.css', './script.js', './study-history.js', './manifest.webmanifest'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)));
  self.skipWaiting();
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.pathname.endsWith('/data/vub.ics')) {
    event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
    return;
  }
  if (event.request.method !== 'GET') return;
  // Load freshly deployed app code when online, retain cached offline fallback.
  const path = url.pathname;
  const isAppFile = path.endsWith('/index.html') || path.endsWith('/script.js')
    || path.endsWith('/style.css') || path.endsWith('/study-history.css') || path.endsWith('/study-history.js') || path.endsWith('/manifest.webmanifest')
    || path.endsWith('/Calender/') || path === '/';
  if (isAppFile) {
    event.respondWith(fetch(event.request).then(response => {
      if (response.ok) {
        const clone = response.clone();
        event.waitUntil(caches.open(CACHE).then(cache => cache.put(event.request, clone)));
      }
      return response;
    }).catch(() => caches.match(event.request)));
    return;
  }
  event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request)));
});