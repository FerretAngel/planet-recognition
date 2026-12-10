/** 在独立 OCR Worker 或调度 Worker 内复用模型会话并释放推理资源。 */
import type { Catalog } from '../catalog'
import { loadModels } from '../models'
import { createFrameRecognizer } from '../recognition'
import type { FrameEvidence } from '../recognition/types'
import { createOcrSessions, type OcrSessions } from '../runtime'
import type { DecodedFrame } from '../video'

/** 一个串行消费图像、拥有模型会话的识别器。 */
export interface OcrEngine {
  /** 当前会话实际使用的推理后端，运行中可能降级。 */
  readonly provider: OcrSessions['provider']
  /** 对本次调用期间有效的帧执行识别。 */
  recognize(source: DecodedFrame): Promise<FrameEvidence>
  /** 待在途推理结束后释放两个模型会话。 */
  release(): Promise<void>
}

/** 加载 OCR 识别资源，在 GPU 推理失败时切换到 WASM 重试当前帧。
 * @param {Catalog} catalog 本次任务使用的识别词库。
 * @param {boolean} preferGpu 是否优先尝试设备 GPU。
 * @returns {Promise<OcrEngine>} 由调用者负责释放的串行识别器。
 */
export async function createOcrEngine(catalog: Catalog, preferGpu: boolean): Promise<OcrEngine> {
  let sessions = await createOcrSessions(await loadModels(), preferGpu)
  let recognize: Awaited<ReturnType<typeof createFrameRecognizer>>
  try {
    recognize = await createFrameRecognizer(sessions, catalog)
  } catch (error) {
    await sessions.release()
    throw error
  }
  return {
    /** 报告当前会话使用的后端。
     * @returns {OcrSessions['provider']} 最近一次成功创建的推理后端。
     */
    get provider() {
      return sessions.provider
    },
    /** 识别一个图像，保持输入句柄所有权不变。
     * @param {DecodedFrame} source 当前帧。
     * @returns {Promise<FrameEvidence>} 对应帧号与时间戳的识别证据。
     */
    async recognize(source) {
      try {
        return await recognize(source)
      } catch (error) {
        if (sessions.provider !== 'webgpu') throw error
        await sessions.release().catch(() => undefined)
        sessions = await createOcrSessions(await loadModels(), false)
        recognize = await createFrameRecognizer(sessions, catalog)
        return recognize(source)
      }
    },
    /** 释放当前使用的推理后端。
     * @returns {Promise<void>} 两个模型会话均已释放。
     */
    release: () => sessions.release(),
  }
}
