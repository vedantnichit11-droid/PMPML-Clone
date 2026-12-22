// Keeps a copy of the app itself (not bus data) so it opens fast, even on a bad connection.
const CACHE = "app-v14";
const APP = ["./", "style.css", "app.js", "icon.svg", "icon-192.png", "manifest.json"];
const LIBRARIES = ["unpkg.com", "fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(APP)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const save = (req, res) => {
  if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
  return res;
};
const appPaths = APP.map(p => new URL(p, self.registration.scope).pathname);

self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (LIBRARIES.includes(url.hostname)) {               // versioned files: the saved copy is fine
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => save(e.request, r))));
  } else if (url.origin === location.origin && appPaths.includes(url.pathname)) {   // newest first, saved copy if offline
    e.respondWith(fetch(e.request).then(r => save(e.request, r)).catch(() => caches.match(e.request)));
  }                                                     // everything else, such as live buses, is never saved
});
