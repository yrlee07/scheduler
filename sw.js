// Offline cache for the mobile / web version: app files first from the network
// (so updates show up), falling back to the last copy when offline.
const CACHE = "scheduler-v35";
const SHELL = ["./", "index.html", "style.css", "app.js", "workspace.js", "config.js", "cloud.js", "web.js", "mock.js", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    // own files skip the browser's HTTP cache (GitHub Pages says max-age=600), so a new version shows on the next launch
    (new URL(e.request.url).origin === self.location.origin ? fetch(e.request.url, { cache: "no-cache" }) : fetch(e.request)).then((res) => {
      if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html")))
  );
});
