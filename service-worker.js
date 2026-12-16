/* ==========================================================================
   Кабинет Виолетты — service worker
   Задача: открываться без интернета и запускаться мгновенно.

   Логика:
   - страницы (HTML) — сначала сеть, при отсутствии сети берём из кеша,
     поэтому после заливки новой версии ты сразу видишь свежую;
   - скрипты, иконки, шрифты — из кеша, в фоне обновляются;
   - запросы к Firebase (вход, база) и Pinterest НЕ кешируются никогда,
     иначе синхронизация получит устаревший ответ.
   ========================================================================== */

const VERSION = 'vi-cabinet-v65';   /* v65: гирлянда за шапкой + 2–3 ветки поверх неё; сжатые копии и сжатая синхронизация */
const CORE = `vi-core-${VERSION}`;
const RUNTIME = `vi-run-${VERSION}`;

/* файлы, без которых кабинет не запустится */
const PRECACHE = [
  './',
  './index.html',
  './widget.html',
  './cloud.js',
  './sync.js',
  './sync-config.js',
  './photos-config.js',
  './manifest.webmanifest',
  './favicon.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './icon-180.png'
];

/* домены, которые кешировать нельзя */
const NO_CACHE = [
  'firestore.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'firebaseio.com',
  'pinterest.com',
  'raw.githubusercontent.com'
];

/* ---------- установка ---------- */
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CORE);
    /* каждый файл отдельно: если один не скачался — остальные всё равно в кеше */
    await Promise.all(PRECACHE.map(async (url) => {
      try {
        const res = await fetch(url, { cache: 'reload' });
        if (res && (res.ok || res.type === 'opaque')) await cache.put(url, res);
      } catch (_) { /* пропускаем неудачный файл */ }
    }));
    await self.skipWaiting();
  })());
});

/* ---------- активация ---------- */
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    /* чистим кеши прошлых версий */
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k !== CORE && k !== RUNTIME).map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

/* ---------- перехват запросов ---------- */
self.addEventListener('fetch', (e) => {
  const req = e.request;

  /* кешируем только чтение */
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (_) { return; }

  /* служебные домены — только напрямую в сеть */
  if (NO_CACHE.some((h) => url.hostname.endsWith(h))) return;

  /* переход по адресу: сначала сеть, иначе кеш */
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(CORE);
        cache.put(req, fresh.clone()).catch(() => {});
        return fresh;
      } catch (_) {
        const cache = await caches.open(CORE);
        return (await cache.match(req)) ||
               (await cache.match('./index.html')) ||
               (await cache.match('./')) ||
               new Response('нет сети', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    })());
    return;
  }

  /* шрифты Google: сначала кеш — они не меняются */
  if (url.hostname.endsWith('fonts.googleapis.com') || url.hostname.endsWith('fonts.gstatic.com')) {
    e.respondWith((async () => {
      const cache = await caches.open(RUNTIME);
      const hit = await cache.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (_) {
        return hit || Response.error();
      }
    })());
    return;
  }

  /* страницы: сначала сеть, кеш — только если сети нет.
     Раньше HTML отдавался из кеша, поэтому после заливки новой версии
     первый заход показывал старую страницу и требовал второго обновления. */
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const cache = await caches.open(RUNTIME);
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (_) {
        const hit = await cache.match(req);
        if (hit) return hit;
        const core = await caches.open(CORE);
        return (await core.match(req)) || (await core.match('./index.html')) || Response.error();
      }
    })());
    return;
  }

  /* свой сайт: картинки и шрифты — из кеша, КОД (js) — сначала сеть.
     Раньше js тоже брался из кеша: после заливки новой версии браузер
     продолжал работать по старому облаку, и число «в облаке» не появлялось. */
  if (url.origin === self.location.origin) {
    const isCode = /\.js($|\?)/.test(url.pathname);
    e.respondWith((async () => {
      const cache = await caches.open(RUNTIME);
      if (isCode) {
        try {
          const res = await fetch(req);
          if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        } catch (_) {
          const hit = await cache.match(req);
          if (hit) return hit;
          const core = await caches.open(CORE);
          return (await core.match(req)) || Response.error();
        }
      }
      const hit = await cache.match(req);
      const net = fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      }).catch(() => null);
      if (hit) { net; return hit; }
      const res = await net;
      return res || Response.error();
    })());
  }
});

/* ---------- команда «обновись сейчас» ---------- */
self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING' || (e.data && e.data.type === 'SKIP_WAITING')) {
    self.skipWaiting();
  }
});
