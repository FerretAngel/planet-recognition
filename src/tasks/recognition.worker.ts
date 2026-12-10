/** 在识别线程中复用同一套模型，消费可转移的视频帧。 */
import type { Catalog } from '../catalog'
import { createOcrEngine, type OcrEngine } from './ocr-engine'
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
      /** 首个槽位优先使用 WebGPU，其他槽位和超时替换线程使用 WASM。 */
      preferGpu: boolean
    }
  | {
      /** 使用创建好的会话识别一帧。 */
      type: 'frame'
      /** 线程拥有并负责释放的转移句柄。 */
      frame: DecodedFrame
    }
)
let engine: OcrEngine | undefined

/** 消费单个调度事件，返回关联的结果或错误。
 * @param {MessageEvent<Request>} event 带任务标识的请求。
 * @returns {Promise<void>} 结果已发送且本帧句柄已释放。
 */
self.onmessage = async (event: MessageEvent<Request>) => {
  const request = event.data
  try {
    if (request.type === 'init') {
      engine = await createOcrEngine(request.catalog, request.preferGpu)
      self.postMessage({ taskId: request.taskId, type: 'ready', provider: engine.provider })
      return
    }
    if (!engine) throw new Error('识别模型尚未初始化')
    const frame = await engine.recognize(request.frame)
    self.postMessage({ taskId: request.taskId, type: 'result', frame, provider: engine.provider })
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
