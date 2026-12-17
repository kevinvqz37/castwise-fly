// Service Worker — 釣りナビ PRO offline support
// Network-first for pages (so new deploys show up immediately), cache-first for hashed build assets.
const CACHE = "castwise-v5";
const PRECACHE = ["/", "/index.html"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)));
  self.skipWaiting();
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
  ));
  self.clients.claim();
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  // Pages: network first, fall back to cache when offline
  if (req.mode === "navigate" || req.headers.get("accept")?.includes("text/html")) {
    e.respondWith(
      fetch(req).then(res => {
        const clone = res.clone();
        caches.open(CACHE).then(c => c.put(req, clone));
        return res;
      }).catch(() => caches.match(req).then(r => r || caches.match("/index.html")))
    );
    return;
  }

  // Hashed build assets (/assets/name-HASH.js) never change: cache first.
  if (url.pathname.startsWith("/assets/")) {
    e.respondWith(
      caches.match(req).then(cached => cached || fetch(req).then(res => {
        if (res.ok) { const clone = res.clone(); caches.open(CACHE).then(c => c.put(req, clone)); }
        return res;
      }))
    );
    return;
  }

  // Everything else (sprites, icons, fish pages' images...) keeps its name across deploys:
  // serve the cached copy instantly but refresh it in the background, so an updated image
  // reaches users on their next visit instead of never (cache-first used to pin old copies).
  e.respondWith(
    caches.open(CACHE).then(c => c.match(req).then(cached => {
      const fresh = fetch(req).then(res => {
        if (res.ok) c.put(req, res.clone());
        return res;
      });
      if (cached) { e.waitUntil(fresh.catch(() => {})); return cached; }
      return fresh;
    }))
  );
});

// ─── Bite alerts (Web Push from /api/cron-alerts) ─────────────────────────────
self.addEventListener("push", e => {
  let d;
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: "Castwise", body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "🎣 Castwise", {
    body: d.body || "",
    icon: "/icon-192.png",
    badge: "/icon-96.png",
    tag: d.tag || "bite",
    renotify: true,
    data: { url: d.url || "/" },
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/", self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const open = list.find(c => c.url.startsWith(self.location.origin));
    if (open) { open.navigate?.(url); return open.focus(); }
    return self.clients.openWindow(url);
  }));
});
