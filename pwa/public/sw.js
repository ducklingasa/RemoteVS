// Service worker: shows push notifications and handles their Allow/Skip buttons. No fetch caching; the app always talks to the PC directly.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : "" };
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      // The reader is already looking at the app, so a notification would only be noise.
      if (!data.force && windows.some((w) => w.visibilityState === "visible")) return undefined;
      return self.registration.showNotification(data.title || "My Copilot Remote", {
        body: data.body || "",
        icon: "/icon-192.png",
        // Android draws the status-bar badge from the alpha channel only, so it needs a white-on-transparent image.
        badge: "/badge-96.png",
        tag: data.tag || "copilot-remote",
        renotify: true,
        ...(Array.isArray(data.actions) && data.codes ? { actions: data.actions.slice(0, 2) } : {}),
        data: { url: data.url || "/", codes: data.codes || null, tag: data.tag || "copilot-remote" },
      });
    }),
  );
});

// Tells the reader what a button press did, then removes the notice again so it does not linger.
function showResult(tag, text) {
  return self.registration
    .showNotification(text, { tag, icon: "/icon-192.png", badge: "/badge-96.png", silent: true, data: { url: "/" } })
    .then(() => new Promise((resolve) => setTimeout(resolve, 4000)))
    .then(() => self.registration.getNotifications({ tag }))
    .then((list) => list.forEach((n) => n.close()));
}

function runAction(event) {
  const info = event.notification.data || {};
  const code = info.codes && info.codes[event.action];
  const tag = info.tag || "copilot-remote";
  if (!code) return showResult(tag, "This approval is no longer available. Open the app.");
  return fetch("/action?code=" + encodeURIComponent(code), { method: "POST" })
    .then((r) => r.json().catch(() => ({ ok: false, message: "Unexpected answer." })))
    .catch(() => ({ ok: false, message: "The PC could not be reached." }))
    .then((r) => showResult(tag, r.ok ? r.message : "Not applied: " + r.message));
}

self.addEventListener("notificationclick", (event) => {
  if (event.action) {
    event.waitUntil(runAction(event));
    return;
  }
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      return open ? open.focus() : self.clients.openWindow((event.notification.data && event.notification.data.url) || "/");
    }),
  );
});
