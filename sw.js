/*
 * Service worker — CodeRead PWA
 * Cache-first for CDN assets, network-first for same-origin files.
 * Cache name: coderead-v1.
 * CDN hosts allowed: cdn.jsdelivr.net (ZXing, lazy-loaded),
 * fonts.googleapis.com, fonts.gstatic.com.
 */

const CACHE = 'coderead-v1';

// Origins we treat as immutable CDN assets (versioned URLs, safe to cache
// aggressively). Covers jsDelivr and Google Fonts.
const CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com'
];

// On install, take over immediately; on activate, drop caches from older
// versions of this worker so storage doesn't grow forever.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  // Only cache GET requests — POST/PUT etc. can't be replayed safely.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (CDN_HOSTS.includes(url.hostname)) {
    // CDN files: cache-first. These are versioned, immutable URLs, so a
    // cached copy is always correct — and it's what makes offline work.
    event.respondWith(
      caches.match(request).then(hit => {
        if (hit) return hit;
        return fetch(request).then(res => {
          // Only store successful responses (avoid caching error pages).
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then(cache => cache.put(request, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  if (url.origin === location.origin) {
    // Same-origin files (the HTML pages, manifest, icons): network-first so
    // users get fresh code, with the cache as an offline fallback.
    event.respondWith(
      fetch(request).then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(cache => cache.put(request, copy));
        }
        return res;
      }).catch(() => caches.match(request).then(hit => hit || Response.error()))
    );
  }
});
