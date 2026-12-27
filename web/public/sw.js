/*
 * Runs beside the web app, also while it's closed: shows push notifications, and a page that says
 * so when there's no connection. It keeps nothing else, so nobody gets stuck on an old version.
 * The Android app doesn't use it. Pushes are sent by api/src/web_push.rs.
 */

// Change the number when one of these files changes.
const CACHE = "offline-1";
const OFFLINE = "/offline.html";
const FILES = [OFFLINE, "/offline.js", "/icons/icon-180.png"];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const { pathname } = new URL(e.request.url);
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).catch(async () => (await caches.match(OFFLINE)) || Response.error()));
  } else if (e.request.referrer && FILES.includes(pathname)) {
    // What the offline page itself needs.
    e.respondWith(fetch(e.request).catch(async () => (await caches.match(pathname)) || Response.error()));
  }
});

/* ---------- notifications ---------- */

const SAFARI = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent);

self.addEventListener("push", (e) => {
  let push = {};
  try {
    push = e.data.json();
  } catch {
    // Still shown below: Safari takes the permission away from apps that get a push and show nothing.
  }
  e.waitUntil(show(push));
});

async function show({ title = "Human", body = "You have something new", url = "/", tag = "human" }) {
  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // Someone looking at Human already sees it there.
  const looking = pages.some((p) => p.visibilityState === "visible");
  if (looking && !SAFARI) return;
  await self.registration.showNotification(title, {
    body,
    tag,
    // Another message in the same chat replaces the one before it, but still makes a sound.
    renotify: /^(chat|call)-/.test(tag),
    silent: looking,
    icon: "/icons/icon-192.png",
    data: { url },
  });
  const shown = await self.registration.getNotifications();
  if (looking) shown.filter((n) => n.tag === tag).forEach((n) => n.close());
  // The number on the app's icon. Opening the app sets it to the exact count.
  else await self.navigator.setAppBadge?.(shown.length).catch(() => {});
}

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (pages) => {
      const page = pages.find((p) => p.focused) || pages.find((p) => p.visibilityState === "visible") || pages[0];
      if (!page) return self.clients.openWindow(url.href);
      // The page goes there itself (Phone.jsx), so a call or something half written isn't lost.
      page.postMessage({ type: "open", path: url.pathname + url.search });
      return page.focus();
    })
  );
});
