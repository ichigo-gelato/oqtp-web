// Change this version whenever any cached runtime asset or WASM binary changes.
const CACHE = 'oqtp-preview-071206b1a070979b';
const ASSETS = ['./', './index.html', './style.css', './app.js', './worker.js', './storage.js', './icon.svg', './manifest.webmanifest', './pkg/oqtp_web.js', './pkg/oqtp_web_bg.wasm'];
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS))); });
// No skipWaiting: a new build only activates after existing clients have closed.
self.addEventListener('activate', event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('oqtp-preview-') && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(event.request)) || fetch(event.request)));
});
