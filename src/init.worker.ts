/** 在与识别相同的线程环境中验证本地资源和推理支持。 */
import { loadModels } from './models'
import { createOcrSessions } from './runtime'

/** 初始化两个真实会话并归还设备资源。
 * @returns {Promise<void>} 向页面发送进度及最终状态。
 */
self.onmessage = async function initialize(): Promise<void> {
  let stage = 'resources'
  try {
    const models = await loadModels(({ message, completed, total }) => self.postMessage({ message: message + '（' + completed + '/' + total + '）' }))
    self.postMessage({ message: '正在验证文字检测与识别模型' })
    stage = 'runtime'
    const sessions = await createOcrSessions(models)
    await sessions.release()
    self.postMessage({ ready: true })
  } catch (error) {
    self.postMessage({ stage: error instanceof TypeError ? 'resources' : stage, error: error instanceof Error ? error.message : String(error) })
  }
}
