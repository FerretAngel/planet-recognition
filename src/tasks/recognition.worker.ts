/** 在识别线程中复用同一套模型，消费可转移的视频帧。 */
import type { Catalog } from '../catalog'
import { loadModels } from '../models'
import { createOcrSessions, type OcrSessions } from '../runtime'
import { createFrameRecognizer } from '../recognition'
import type { DecodedFrame } from '../video'

/** 主线程初始化或分发一帧的请求。 */
type Request = {
  /** 调度器用于关联结果与任务的标识。 */
  taskId: string
} & (
  | {
      /** 为新建线程加载会话。 */
      type: 'init'
      /** 固定在任务开始时的图鉴快照。 */
      catalog: Catalog
      /** 正常运行时优先 WebGPU，替换超时线程时直接使用 WASM。 */
      preferGpu: boolean
    }
  | {
      /** 使用创建好的会话识别一帧。 */
      type: 'frame'
      /** 线程拥有并负责释放的转移句柄。 */
      frame: DecodedFrame
    }
)
let catalog: Catalog | undefined
let sessions: OcrSessions | undefined
let recognize: Awaited<ReturnType<typeof createFrameRecognizer>> | undefined

/** 消费单个调度事件，返回关联的结果或错误。
 * @param {MessageEvent<Request>} event 带任务标识的请求。
 * @returns {Promise<void>} 结果已发送且本帧句柄已释放。
 */
self.onmessage = async (event: MessageEvent<Request>) => {
  const request = event.data
  try {
    if (request.type === 'init') {
      catalog = request.catalog
      sessions = await createOcrSessions(await loadModels(), request.preferGpu)
      recognize = await createFrameRecognizer(sessions, catalog)
      self.postMessage({ taskId: request.taskId, type: 'ready' })
      return
    }
    if (!recognize || !sessions || !catalog) throw new Error('识别模型尚未初始化')
    let frame
    try {
      frame = await recognize(request.frame)
    } catch (error) {
      // 显卡可能到首次遇到动态张量尺寸时才报错，保留原帧并改用 WASM 重试。
      if (sessions.provider !== 'webgpu') throw error
      await sessions.release().catch(() => undefined)
      sessions = await createOcrSessions(await loadModels(), false)
      recognize = await createFrameRecognizer(sessions, catalog)
      frame = await recognize(request.frame)
    }
    self.postMessage({ taskId: request.taskId, type: 'result', frame })
  } catch (error) {
    self.postMessage({
      taskId: request.taskId,
      type: 'error',
      error: error instanceof Error ? error.message : String(error),
    })
  } finally {
    if (request.type === 'frame') request.frame.frame.close()
  }
}
