/** 在调用线程初始化浏览器推理会话，每个识别 Worker 在任务期间持有一对会话。 */
import { env, InferenceSession, Tensor } from 'onnxruntime-web/webgpu'
import type { ModelResources } from './models'

export { Tensor }

/** Worker 可复用的检测与识别会话。 */
export interface OcrSessions {
  /** 全帧 DB 文字检测会话。 */
  detection: InferenceSession
  /** 裁图批次的 CTC 识别会话。 */
  recognition: InferenceSession
  /** 包含 CTC 空白及末尾空格的索引字典。 */
  dictionary: string[]
  /** 实际选用的推理后端。 */
  provider: 'webgpu' | 'wasm'
  /** 释放当前 Worker 的两个会话。 */
  release(): Promise<void>
}

/**
 * 优先用可用 GPU 创建会话，再按需尝试 WASM。
 * @param {ModelResources} models 已校验的官方模型。
 * @param {boolean} [preferGpu=true] 是否先尝试 WebGPU。
 * @returns {Promise<OcrSessions>} 推理会话和匹配的解码字典。
 */
export async function createOcrSessions(models: ModelResources, preferGpu = true): Promise<OcrSessions> {
  env.wasm.numThreads = 1
  env.wasm.wasmPaths = {
    wasm: new URL('../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm', import.meta.url)
      .href,
  }
  const providers: OcrSessions['provider'][] = ['wasm']
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu
  if (preferGpu && (await gpu?.requestAdapter().catch(() => null))) providers.unshift('webgpu')
  const failures: string[] = []
  for (const provider of providers) {
    let detection: InferenceSession | undefined
    try {
      const options: InferenceSession.SessionOptions = {
        executionProviders: [provider],
        graphOptimizationLevel: 'all',
      }
      detection = await InferenceSession.create(models.detection, options)
      const recognition = await InferenceSession.create(models.recognition, options)
      const detector = detection
      return {
        detection,
        recognition,
        dictionary: models.dictionary,
        provider,
        /** 释放图优化缓存、张量和设备资源。@returns {Promise<void>} 两个会话均已释放。 */
        async release() {
          await Promise.all([detector.release(), recognition.release()])
        },
      }
    } catch (error) {
      await detection?.release()
      failures.push(`${provider}: ${String(error)}`)
    }
  }
  if (
    failures.some((message) =>
      /failed to fetch|fetching.*failed|networkerror|loading.*wasm.*failed|HTTP status/i.test(message),
    )
  ) {
    throw new TypeError('推理运行文件加载失败，请检查网络后重试。')
  }
  throw new Error(`设备无法运行 OCR 模型。\n${failures.join('\n')}`)
}
