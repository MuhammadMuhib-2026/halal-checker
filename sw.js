// Keeps the app on the device, so it opens fast and checks food without internet.
const BIG = "big-1";    // readers: change the number only when files in models/ or vendor/ change
const APP = "app-5";
const FILES = ["./", "look.css", "app.js", "reader.js", "checker.js", "places.js", "marks.js", "config.js", "data/languages.json", "data/words.json",
  "manifest.webmanifest", ...["scene", "lantern", "steam", "tile", "icon", "plate", "bowl", "kebab", "basket", "mosque"].map(n => `img/${n}.svg`)];

self.addEventListener("install", e => e.waitUntil(caches.open(APP).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys()
  .then(keys => Promise.all(keys.filter(k => k !== BIG && k !== APP).map(k => caches.delete(k)))).then(() => self.clients.claim())));

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // maps and searches go straight to the internet
  if (/\/(models|vendor)\//.test(url.pathname)) { // big files: the saved copy first
    e.respondWith(caches.open(BIG).then(async c => {
      const saved = await c.match(e.request);
      if (saved) return saved;
      const fresh = await fetch(e.request);
      if (fresh.status === 200) e.waitUntil(c.put(e.request, fresh.clone()).catch(() => {}));
      return fresh;
    }));
  } else { // the app itself: the newest version first, the saved copy without internet
    e.respondWith(caches.open(APP).then(async c => {
      try {
        const fresh = await fetch(e.request, {cache: "no-cache"});
        if (fresh.ok) e.waitUntil(c.put(e.request, fresh.clone()).catch(() => {}));
        return fresh;
      } catch (problem) {
        const saved = await c.match(e.request, {ignoreSearch: true}) || (e.request.mode === "navigate" && await c.match("./"));
        if (saved) return saved;
        throw problem;
      }
    }));
  }
});
