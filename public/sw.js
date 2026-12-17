// omp collab dashboard service worker: shows Web Push notifications and opens what they are about on click.
importScripts("/notifications.js");

async function pushInEnglish() {
	const pref = await caches.match("/language", { cacheName: "omp-deck-preferences" }).catch(() => null);
	return pref ? (await pref.text()) === "en" : !/^ko\b/i.test(navigator.language);
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
	let data = {};
	try {
		data = event.data ? event.data.json() : {};
	} catch {
		data = { title: "omp deck", body: event.data ? event.data.text() : "" };
	}
	event.waitUntil(pushInEnglish().then(english => {
		if (english) englishNotification(data);
		return self.registration.showNotification(data.title || "omp deck", {
			body: data.body || "",
			tag: data.tag,
			renotify: Boolean(data.tag),
			icon: "/icon.svg",
			badge: "/icon.svg",
			data: { url: data.url || "/", id: data.id || null, kind: data.kind || null },
		});
	}));
});

self.addEventListener("notificationclick", event => {
	event.notification.close();
	const { url = "/", id = null } = event.notification.data || {};
	event.waitUntil(
		(async () => {
			// Reuse the dashboard and its live sessions instead of opening another guest.
			if (id) {
				const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
				const dashboard = windows.find(w => {
					const u = new URL(w.url);
					return u.origin === self.location.origin && u.pathname === "/";
				});
				if (dashboard) {
					await dashboard.focus();
					dashboard.postMessage({ type: "open-notification", id });
					return;
				}
			}
			await self.clients.openWindow(new URL(id ? `/?n=${encodeURIComponent(id)}` : url, self.location.origin).href);
		})(),
	);
});
