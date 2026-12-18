// ClassClaim offline helper. Always tries the network first, so updates show up right away;
// a saved copy of the app's own files is only used when there's no connection.
const CACHE = "classclaim-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;
  // Always ask the server whether a file changed (cheap when it hasn't), so updates show up right away
  // instead of after the browser's 10-minute cache. The page itself is fetched by address so it can skip the cache too.
  e.respondWith(
    (req.mode === "navigate" ? fetch(req.url, { cache: "no-cache", credentials: "same-origin" }) : fetch(req, { cache: "no-cache" })).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match("./index.html")))
  );
});

// Push notifications: show them, and open the right page when one (or its button) is tapped.
self.addEventListener("push", (e) => {
  let msg = {};
  try { msg = e.data ? e.data.json() : {}; } catch { msg = { title: "ClassClaim", body: e.data && e.data.text() }; }
  const actions = (msg.actions || []).slice(0, 2);
  e.waitUntil(self.registration.showNotification(msg.title || "ClassClaim", {
    body: msg.body || "",
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    tag: msg.tag,
    renotify: !!msg.tag,
    data: { url: msg.url, actions: Object.fromEntries(actions.map((a) => [a.action, a.url || null])) },
    actions: actions.map((a) => ({ action: a.action, title: a.title })),
  }));
});

self.addEventListener("notificationclick", (e) => {
  const n = e.notification;
  n.close();
  const data = n.data || {};
  // A button with no page (like "I'm going") just dismisses the notification.
  const url = e.action ? data.actions && data.actions[e.action] : data.url || "./";
  if (!url) return;
  const target = new URL(url, self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
    const win = wins.find((w) => w.url.startsWith(self.registration.scope));
    if (win) return win.focus().then((w) => (w || win).navigate(target)).catch(() => self.clients.openWindow(target));
    return self.clients.openWindow(target);
  }));
});
