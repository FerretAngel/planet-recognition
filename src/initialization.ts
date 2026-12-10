/** 检查当前构建和浏览器能力，在有时限的独立线程中验证模型。 */
import { type Catalog, loadCatalog } from './catalog'
import { background } from './tasks/background'
import { waitForForeground } from './tasks/watchdog'

/** 初始化时可向用户逐项展示的浏览器能力问题。 */
export class BrowserCompatibilityError extends Error {
  /** 具体缺失的能力或推理后端诊断。 */
  readonly reasons: string[]
  /** 构建能力提示。
   * @param {string[]} reasons 需要浏览器提供的能力。
   */
  constructor(reasons: string[]) {
    super('当前运行环境无法识别视频')
    this.reasons = reasons
  }
}

/** 在独立 Worker 验证推理会话，并取得业务页面可用的图鉴版本。
 * @param {(message: string) => void} progress 当前检查步骤。
 * @param {AbortSignal} signal 页面重试或卸载时取消等待。
 * @returns {Promise<Catalog>} 当前可开始识别的图鉴快照。
 */
export async function initializeApp(
  progress: (message: string) => void,
  signal: AbortSignal = new AbortController().signal,
): Promise<Catalog> {
  const capabilities = [
    ['安全连接（HTTPS 或 localhost）', window.isSecureContext],
    ['本地数据库', typeof indexedDB !== 'undefined'],
    ['后台处理线程', typeof Worker !== 'undefined'],
    ['逐帧视频解码', typeof VideoDecoder !== 'undefined' && typeof VideoFrame !== 'undefined'],
    ['帧图像处理', typeof OffscreenCanvas !== 'undefined'],
    ['资源完整性校验', !!globalThis.crypto?.subtle],
  ] as const
  const missing = capabilities.filter(([, available]) => !available).map(([label]) => label)
  if (missing.length) throw new BrowserCompatibilityError(missing)
  progress('正在读取图鉴数据')
  const catalog = await waitForForeground(loadCatalog(), {
    milliseconds: 120_000,
    signal,
    message: '读取图鉴数据超时，请检查网络和浏览器存储后重试。',
  })
  progress('正在检查本地推理能力')
  try {
    await background.initialize(progress)
  } catch (error) {
    if ((error as { incompatible?: boolean })?.incompatible)
      throw new BrowserCompatibilityError([String(error)])
    throw error
  }
  return catalog
}
