// SchaltFlow Logic Lightweight PWA Service Worker
// - Scoped strictly to /logic/ so /api/*, /analog/*, and / hub routes are never intercepted
// - Network-first for HTML navigations so Cloudflare Workers deploys update immediately
// - Stale-while-revalidate for /logic/* static assets for instant offline startup

const BASE_PATH = '/logic/';
const CACHE_PREFIX = 'schaltflow-logic-static-';
const CACHE_NAME = `${CACHE_PREFIX}v0.28-r0.0`;
const PRECACHE_URLS = [
  `${BASE_PATH}`,
  `${BASE_PATH}index.html`,
  `${BASE_PATH}manifest.webmanifest`,
  `${BASE_PATH}favicon.svg`,
  `${BASE_PATH}favicon-32.png`,
  `${BASE_PATH}icon-192.png`,
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .catch(() => undefined),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (k) => k !== CACHE_NAME && (k.startsWith(CACHE_PREFIX) || k.startsWith('logicflow-')),
            )
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept Hub (/), API (/api/*), or sibling apps (/analog/*, /digital/*)
  if (!url.pathname.startsWith(BASE_PATH)) return;

  // Navigation requests: network-first, fallback to cached app shell when offline
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            void caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(`${BASE_PATH}index.html`, clone));
          }
          return res;
        })
        .catch(() => caches.match(`${BASE_PATH}index.html`)),
    );
    return;
  }

  // Same-origin /logic/* static assets: stale-while-revalidate
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    }),
  );
});
