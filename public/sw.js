/** 按已完成安装的版本提供离线页面，只缓存本应用作用域下的静态资源。 */
const base = self.registration.scope
const prefix = 'planet:pwa:' + base
const meta = prefix + ':meta'
const marker = new URL('.pwa/active', base).href
const images = prefix + ':images'

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

/** 为导航选择已完整校验的页面；旧标签页仍可按内容哈希读取旧脚本。
 * @param {Request} request 当前同源 GET 请求。
 * @param {string} path 相对于本应用的资源路径。
 * @returns {Promise<Response>} 已缓存的响应或网络响应。
 */
async function serve(request, path) {
  const stored = await caches.match(marker, { cacheName: meta })
  const build = stored && (await stored.json()).build
  if (build) {
    const url = request.mode === 'navigate' ? new URL('index.html', base).href : request.url
    const hit = await caches.match(url, { cacheName: prefix + ':' + build, ignoreSearch: true })
    if (hit) return hit
    if (path.startsWith('assets/')) {
      for (const name of await caches.keys()) {
        if (!name.startsWith(prefix + ':') || name === meta || name === images) continue
        const old = await caches.match(url, { cacheName: name })
        if (old) return old
      }
    }
  }
  if (/^catalog\/[a-f0-9]{40}\/icons\//.test(path)) {
    const cache = await caches.open(images)
    const hit = await cache.match(request)
    if (hit) return hit
    const response = await fetch(request)
    if (response.ok) await cache.put(request, response.clone()).catch(() => undefined)
    return response
  }
  return fetch(request)
}

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET' || !req.url.startsWith(base) || req.headers.has('X-Planet-Prepare')) return
  const path = new URL(req.url).pathname.slice(new URL(base).pathname.length)
  if (
    path === '' ||
    path === 'index.html' ||
    /^(assets|icons|catalog)\//.test(path) ||
    path === 'manifest.webmanifest'
  )
    event.respondWith(serve(req, path))
})

// 新页面成功启动且没有其他打开的页面时，才回收旧代码缓存。
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'cleanup') return
  event.waitUntil(
    navigator.locks.request(prefix, async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      if (clients.some((c) => c.url.startsWith(base) && c.id !== event.source?.id)) return
      const stored = await caches.match(marker, { cacheName: meta })
      if (!stored || (await stored.json()).build !== event.data.build) return
      for (const name of await caches.keys()) {
        if (
          name.startsWith(prefix + ':') &&
          name !== meta &&
          name !== images &&
          name !== prefix + ':' + event.data.build
        )
          await caches.delete(name)
      }
    }),
  )
})
