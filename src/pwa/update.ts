/** 比较公开发布记录，完整准备并校验静态版本，最后一次写入才切换离线入口。 */
import type modelManifest from '../model-assets.json'
import releases from './releases.json'

declare const __BUILD_ID__: string
export const currentBuild = __BUILD_ID__
export const currentVersion = releases[0].version
export const base = new URL(import.meta.env.BASE_URL, location.href).href
const prefix = 'planet:pwa:' + base
const marker = new URL('.pwa/active', base).href
export type Release = (typeof releases)[number]

/** 站点的轻量发布公告。 */
export interface Publication {
  /** 产品发布号，用于决定是否展示日志。 */
  version: string
  /** 唯一构建号，用于定位不可变资源清单。 */
  build: string
  /** 新到旧的各版本公告。 */
  releases: Release[]
}

/** 按三段数字版本号比较两个发行版本。
 * @param {string} a 左侧版本。
 * @param {string} b 右侧版本。
 * @returns {number} 正数表示左侧版本更新。
 */
export function compareVersion(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true })
}

/** 只查询公告，不注册新版缓存或获取新版资源。
 * @returns {Promise<Publication>} 经过基本结构验证的版本清单。
 */
export async function checkLatest(): Promise<Publication> {
  const response = await fetch(new URL('version.json', base), {
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error('无法读取在线版本')
  const info: Publication = await response.json()
  if (
    !/^\d+\.\d+\.\d+$/.test(info.version) ||
    !/^[a-zA-Z0-9-]+$/.test(info.build) ||
    !Array.isArray(info.releases) ||
    info.releases[0]?.version !== info.version ||
    !info.releases.every(
      (r) =>
        /^\d+\.\d+\.\d+$/.test(r.version) &&
        Array.isArray(r.changes) &&
        r.changes.every((c) => typeof c === 'string'),
    )
  )
    throw new Error('发布信息不完整，请稍后重试')
  return info
}

/** 准备当前版本的首次离线安装或用户选中的目标版本。
 * @param {Pick<Publication,'build'|'version'>} target 允许安装的确切构建。
 * @param {Function} report 当前准备阶段。
 * @param {boolean} initial 首次离线缓存不得覆盖已启用的其他版本。
 * @returns {Promise<boolean>} 目标构建已可从当前作用域离线启动。
 */
export async function prepareRelease(
  target: Pick<Publication, 'build' | 'version'>,
  report: (step: string) => void,
  initial = false,
): Promise<boolean> {
  if (!navigator.serviceWorker || !globalThis.caches || !navigator.locks)
    throw new Error('此浏览器无法准备离线更新，请使用支持 PWA 的浏览器。')
  report('正在连接离线服务')
  const workerUrl = new URL('sw.js', base).href
  if (navigator.serviceWorker.controller?.scriptURL !== workerUrl)
    await navigator.serviceWorker.register(workerUrl, { scope: base, updateViaCache: 'none' })
  // 页面必须已由该作用域接管，否则离线刷新可能直接落到网络。
  const signal = AbortSignal.timeout(20000)
  if (navigator.serviceWorker.controller?.scriptURL !== workerUrl)
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        navigator.serviceWorker.removeEventListener('controllerchange', finish)
        signal.removeEventListener('abort', finish)
        if (navigator.serviceWorker.controller?.scriptURL === workerUrl) resolve()
        else reject(new Error('离线服务尚未就绪，请重试'))
      }
      navigator.serviceWorker.addEventListener('controllerchange', finish)
      signal.addEventListener('abort', finish, { once: true })
      if (navigator.serviceWorker.controller?.scriptURL === workerUrl) finish()
    })
  return navigator.locks.request(prefix, async () => {
    const meta = await caches.open(prefix + ':meta')
    const stored = await meta.match(marker)
    const active = stored && (await stored.json())
    const name = prefix + ':' + target.build
    if (active?.build === target.build && (await caches.has(name))) return true
    if (initial && active && active.build !== target.build) return false
    const response = await fetch(new URL(`release-${target.build}.json`, base), {
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw new Error('无法读取目标版本的资源清单，请重新检查更新')
    const pack: {
      version: string
      build: string
      assets: { path: string; sha256: string }[]
      models: typeof modelManifest
    } = await response.json()
    if (
      pack.build !== target.build ||
      pack.version !== target.version ||
      !pack.assets.some((a) => a.path === 'index.html')
    )
      throw new Error('资源清单与所选版本不一致')
    const cache = await caches.open(name)
    try {
      let done = 0
      for (const asset of pack.assets) {
        report(`正在校验应用资源（${++done}/${pack.assets.length}）`)
        const url = new URL(asset.path, base)
        if (!url.href.startsWith(base) || !/^[a-f0-9]{64}$/.test(asset.sha256))
          throw new Error('资源清单无效')
        // 资源名带内容哈希时可复用旧包中的相同资源，仍要验证字节。
        const reused =
          active &&
          asset.path.startsWith('assets/') &&
          (await caches.match(url, { cacheName: prefix + ':' + active.build }))
        const res =
          reused ||
          (await fetch(url, {
            cache: 'no-cache',
            headers: { 'X-Planet-Prepare': '1' },
            signal: AbortSignal.timeout(90000),
          }))
        if (!res.ok) throw new Error('无法下载资源：' + asset.path)
        const digest = await crypto.subtle.digest('SHA-256', await res.clone().arrayBuffer())
        if (
          Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('') !== asset.sha256
        )
          throw new Error('资源校验失败：' + asset.path)
        await cache.put(url, res)
      }
      report('正在检查离线识别模型')
      const { loadModels } = await import('../models')
      await loadModels((p) => report(p.message), pack.models)
      if (!initial && (await checkLatest()).build !== target.build)
        throw new Error('发布版本已变化，请重新检查更新')
      await meta.put(marker, Response.json({ version: target.version, build: target.build }))
      return true
    } catch (error) {
      if (active?.build !== target.build) await caches.delete(name)
      throw error
    }
  })
}
