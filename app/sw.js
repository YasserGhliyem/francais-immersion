// Service Worker PWA — met en cache l'app shell (même origine uniquement).
// Ne bloque JAMAIS Supabase, YouTube, ou les requêtes externes.
const CACHE_NAME = "immersion-fr-v2";
const APP_SHELL = [
  "./",
  "./index.html",
  "./css/style.css",
  "./js/app.js",
  "./js/audios.js",
  "./js/config.js",
  "./js/store.js",
  "./js/timer.js",
  "./js/player.js",
  "./js/catalog.js",
  "./js/coach.js",
  "./js/time.js",
  "./data/catalog.json",
  "./data/messages.json",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Laisse passer toutes les requêtes externes (Supabase, YouTube, CDN, Google Fonts...)
  if (url.origin !== self.location.origin) return;

  // Stratégie Network-First avec repli sur le cache :
  // l'app reçoit toujours les dernières mises à jour quand en ligne, et démarre hors ligne.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || (request.mode === "navigate" ? caches.match("./index.html") : undefined)))
  );
});
