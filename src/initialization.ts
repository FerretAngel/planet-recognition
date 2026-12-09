/** 业务路由初始化守卫。检查当前构建版本和运行能力，再加载本地模型与词库。 */
import { loadCatalog, type Catalog } from './catalog'

declare const __BUILD_ID__: string

/** 检查当前页面与部署端的构建标识。
 * @returns {Promise<boolean>} 页面需要重新加载时为 true。
 */
export async function needsReload(): Promise<boolean> {
  if (import.meta.env.DEV) return false
  const response = await fetch(import.meta.env.BASE_URL + 'version.json', { cache: 'no-store' })
  if (!response.ok) throw new Error('读取应用版本失败，请重试')
  const { build } = await response.json()
  return build !== __BUILD_ID__
}

/** 在独立 Worker 验证推理会话，并取得业务页面可用的图鉴版本。
 * @param {(message: string) => void} progress 当前检查或资源步骤。
 * @returns {Promise<Catalog>} 当前可开始识别的图鉴快照。
 */
export async function initializeApp(progress: (message: string) => void): Promise<Catalog> {
  const capabilities = [
    ['本地数据库', typeof indexedDB !== 'undefined'],
    ['后台处理线程', typeof Worker !== 'undefined'],
    ['逐帧视频解码', typeof VideoDecoder !== 'undefined' && typeof VideoFrame !== 'undefined'],
    ['帧图像处理', typeof OffscreenCanvas !== 'undefined'],
    ['资源完整性校验', !!globalThis.crypto?.subtle],
  ] as const
  const missing = capabilities.filter(([, available]) => !available).map(([label]) => label)
  if (missing.length) throw new Error('缺少' + missing.join('、') + '。请在 HTTPS 或 localhost 中使用支持这些能力的 Chromium 或 Safari 浏览器。')
  progress('正在读取图鉴数据')
  const catalog = await loadCatalog()
  progress('正在检查本地推理能力')
  const worker = new Worker(new URL('./init.worker.ts', import.meta.url), { type: 'module' })
  try {
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error))
        else if (data.ready) resolve()
        else if (data.message) progress(data.message)
      }
      worker.onerror = event => reject(new Error(event.message || '无法启动推理线程，请升级或更换 Chromium 或 Safari 浏览器'))
      worker.postMessage('initialize')
    })
    return catalog
  } finally {
    worker.terminate()
  }
}
