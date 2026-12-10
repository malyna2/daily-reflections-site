// App shell: cache-first, versioned. Episode list: network-first (fallback to cache offline).
// Audio: cache-first (files are immutable, named by HMAC); old audio is evicted when it leaves the list.
const SHELL = "shell-v1";
const AUDIO = "audio-v1";
const DATA = "data-v1";
const SHELL_FILES = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => ![SHELL, AUDIO, DATA].includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== "GET") return;

  if (url.pathname.includes("/audio/")) {
    e.respondWith(cacheFirst(AUDIO, e.request));
  } else if (url.pathname.endsWith("/data/index.enc")) {
    e.respondWith(networkFirst(DATA, e.request));
  } else {
    e.respondWith(networkFirst(SHELL, e.request)); // shell updates show up on next load
  }
});

async function cacheFirst(name, req) {
  const cache = await caches.open(name);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

async function networkFirst(name, req) {
  const cache = await caches.open(name);
  try {
    const res = await fetch(req, { cache: "no-cache" });
    if (res.ok) {
      cache.put(req, res.clone());
      if (name === DATA) pruneAudio(); // drop audio that is no longer referenced
    }
    return res;
  } catch {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw new Error("offline and not cached");
  }
}

// We can't read the (encrypted) list here, so keep audio for at most 8 days by cache insertion order.
async function pruneAudio() {
  const cache = await caches.open(AUDIO);
  const keys = await cache.keys();
  const max = 80; // 8 days x 10 episodes
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) await cache.delete(k);
}
