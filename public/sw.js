// 静态资源缓存版本：修改静态文件后手动 +1，旧缓存自动清理
const VERSION = 3;

const CACHE = 'adbmon-static-v' + VERSION;
const ASSETS = [
  '/',
  '/style.css',
  '/app.js',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

const offline = () =>
  new Response('离线，且页面尚未缓存', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // 逐个 add：单个资源失败（例如旧版本没有某个图标）不能让整个安装失败
      .then((cache) => Promise.all(ASSETS.map((a) => cache.add(a).catch(() => {}))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('adbmon-static-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 只缓存静态壳：仅 GET、同源、非 /api；接口与 WebSocket 一律不经过缓存
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  // 带查询参数的请求（?token= 等）不缓存，避免把令牌写进 Cache Storage
  if (url.search) return;

  // 页面导航：优先网络，离线时回退到缓存的壳
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put('/', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('/').then((hit) => hit || caches.match(req)).then((hit) => hit || offline())),
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((hit) => {
      const fresh = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => hit || offline());
      // 缓存优先，后台静默更新（版本未变也能拿到新文件）
      return hit || fresh;
    }),
  );
});
