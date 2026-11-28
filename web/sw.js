// The build script derives this version from every cached runtime asset.
const VERSION = 'a7acb7d3464004ef';
const PREFIX = `oqtp-preview:${self.registration.scope}:`;
const CACHE = `${PREFIX}${VERSION}`;
const ASSETS = ['./', './index.html', './style.css', './interface.css', './app.js', './worker.js', './storage.js', './rpc.js','./capture.js','./reader-pool.js','./decoder-worker.js','./durable-writer.js','./render.js','./icon.svg', './manifest.webmanifest', './pkg/oqtp_web.js', './pkg/oqtp_web_bg.wasm', './LICENSE.txt', './THIRD_PARTY_NOTICES.md', './source.json'];
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS))); });
// No skipWaiting: a new build only activates after existing clients have closed.
self.addEventListener('activate', event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith(PREFIX) && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || !event.request.url.startsWith(self.registration.scope)) return;
  event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(event.request)) || fetch(event.request)));
});
