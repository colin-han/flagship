// service worker：只缓存页面外壳（同源静态文件），不缓存数据（/v1/ 一律直连网络）。
// 外壳先用缓存、同时后台更新（stale-while-revalidate），下次打开即为新版。
const CACHE = 'flagship-mobile-shell-v1'
const SHELL = ['./', 'app.js', 'api.js', 'crypto.js', 'model.js', 'store.js', 'style.css', 'manifest.webmanifest', 'icon-192.png']

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()))
})

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/v1/')) return
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(e.request)
      const fresh = fetch(e.request)
        .then((res) => {
          if (res.ok) void cache.put(e.request, res.clone())
          return res
        })
        .catch(() => undefined)
      return hit ?? (await fresh) ?? Response.error()
    })
  )
})
