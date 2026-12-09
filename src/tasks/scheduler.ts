/** 对本地视频逐帧施加背压、调度独立识别线程并保留已完成的原始证据。 */
import { MP4 } from 'mediabunny'
import type { Catalog } from '../catalog'
import type { FrameEvidence } from '../recognition/types'
import { openVideo, readFrames, type DecodedFrame, type OpenedVideo } from '../video'
import { maxWorkers, validThresholds, type TaskSettings } from './settings'

/** 任务引擎状态，finished 后由页面持久化再显示已完成。 */
export type TaskStatus =
  | 'initializing'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'finished'
  | 'error'

/** 任务的轻量进度快照，帧数仅统计已收到结果的帧。 */
export interface TaskProgress {
  /** 引擎所处阶段。 */
  status: TaskStatus
  /** 成功处理帧数。 */
  completed: number
  /** 容器可提供的总帧数；未知时直至读完才有值。 */
  total: number | null
  /** 当前正在处理一帧的线程数。 */
  workers: number
  /** 自开始至当前的经过时间（毫秒）。 */
  elapsedMs: number
  /** 初始化、解码或识别错误。 */
  error?: string
}

/** 池内一个工作线程同一时间最多持有一帧。 */
interface Slot {
  /** 原生工作线程。 */
  worker: Worker
  /** 初始化是否结束。 */
  ready: boolean
  /** 正在处理的帧编号。 */
  index: number | null
}

/** 一次任务的调度器；停止后保留 frames，后续任务创建新实例。 */
export class RecognitionTask {
  /** 新任务启动时冻结的参数快照。 */
  readonly settings: Readonly<TaskSettings>
  /** 按实际返回顺序累积的所有完成帧，顺序由 index 还原。 */
  readonly frames: FrameEvidence[] = []
  private slots: Slot[] = []
  private state: TaskStatus = 'initializing'
  private total: number | null = null
  private error?: string
  private startedAt = 0
  private endedAt = 0
  private wake?: () => void
  private result?: Promise<TaskProgress>

  /** 建立任务及不可变的参数快照。
   * @param {string} id 唯一任务标识。
   * @param {Blob} file 本地录屏。
   * @param {Catalog} catalog 固定 SHA 的词库。
   * @param {TaskSettings} settings 任务设置。
   * @param {Function} onProgress 进度及新证据通知。
   */
  constructor(
    readonly id: string,
    private file: Blob,
    private catalog: Catalog,
    settings: TaskSettings,
    private onProgress: (progress: TaskProgress, frame?: FrameEvidence) => void,
  ) {
    if (
      !validThresholds(settings) ||
      !Number.isInteger(settings.workers) ||
      settings.workers < 1 ||
      settings.workers > maxWorkers()
    ) {
      throw new Error('任务设置无效')
    }
    this.settings = Object.freeze({ ...settings })
  }

  /** 读取不可变的当前进度快照。
   * @returns {TaskProgress} 状态、时间、帧数与池大小。
   */
  get progress(): TaskProgress {
    return {
      status: this.state,
      completed: this.frames.length,
      total: this.total,
      error: this.error,
      elapsedMs: this.startedAt ? Math.round((this.endedAt || performance.now()) - this.startedAt) : 0,
      workers: this.slots.filter((slot) => slot.index !== null).length,
    }
  }

  /** 推送变更并唤醒等待就绪、空闲或继续的解码循环。
   * @param {FrameEvidence} frame 可选的新增证据。
   * @returns {void} 监听者同步获得快照。
   */
  private notify(frame?: FrameEvidence): void {
    this.wake?.()
    this.wake = undefined
    this.onProgress(this.progress, frame)
  }

  /** 停止分发新帧，等待已分发帧返回。
   * @returns {void} 等待状态由进度回调反馈。
   */
  pause(): void {
    if (this.state !== 'running') return
    this.state = this.slots.some((slot) => slot.index !== null) ? 'pausing' : 'paused'
    this.notify()
  }

  /** 恢复已经暂停的任务。
   * @returns {void} 复用同一池和解码器。
   */
  resume(): void {
    if (this.state !== 'paused') return
    this.state = 'running'
    this.notify()
  }

  /** 在用户已确认停止后中断推理并保留返回的证据。
   * @returns {void} run() 在释放解码器后返回最终状态。
   */
  stop(): void {
    if (this.state === 'finished' || this.state === 'stopped' || this.state === 'error') return
    this.state = 'stopping'
    this.closeWorkers()
    this.notify()
  }

  /** 启动所有帧识别，同一实例重复调用返回现有任务。
   * @returns {Promise<TaskProgress>} 成功、停止或异常状态，已取得的证据可从 frames 访问。
   */
  run(): Promise<TaskProgress> {
    this.result ??= this.process()
    return this.result
  }

  /** 关停线程，释放线程内的推理会话与未完成视频帧。
   * @returns {void} 清空调度池。
   */
  private closeWorkers(): void {
    for (const slot of this.slots) slot.worker.terminate()
    this.slots = []
  }

  /** 注册一个线程并向其分配本任务词库。
   * @returns {void} 就绪状态通过消息更新。
   */
  private openWorker(): void {
    const worker = new Worker(new URL('./recognition.worker.ts', import.meta.url), { type: 'module' })
    const slot: Slot = { worker, ready: false, index: null }
    this.slots.push(slot)
    /** 关闭失败任务的线程，保留已经成功返回的帧。
     * @param {string} message 线程或协议的错误原因。
     * @returns {void} 调度循环将在下一次检查时清理。
     */
    const fail = (message: string) => {
      if (this.state === 'stopping' || this.state === 'stopped' || this.state === 'error') return
      this.state = 'error'
      this.error = message
      this.closeWorkers()
      this.notify()
    }
    worker.onerror = (event) => fail(event.message || '识别 Worker 加载失败')
    worker.onmessageerror = () => fail('识别 Worker 返回无法读取的消息')
    worker.onmessage = ({ data }) => {
      if (data.taskId !== this.id || !this.slots.includes(slot)) return
      if (data.type === 'error') {
        fail(data.error)
        return
      }
      if (data.type === 'ready') {
        slot.ready = true
        this.notify()
        return
      }
      if (data.type !== 'result' || data.frame?.index !== slot.index) {
        fail('识别结果帧号与所分发任务不一致')
        return
      }
      slot.index = null
      this.frames.push(data.frame)
      if (this.state === 'pausing' && this.slots.every((entry) => entry.index === null)) this.state = 'paused'
      this.notify(data.frame)
    }
    worker.postMessage({ type: 'init', taskId: this.id, catalog: this.catalog })
  }

  /** 仅在有可用消费者时拉取一帧，暂停期间最多保留一个尚未分发的解码帧。
   * @returns {Promise<TaskProgress>} 资源均已释放后的状态。
   */
  private async process(): Promise<TaskProgress> {
    this.startedAt = performance.now()
    let video: OpenedVideo | undefined
    let frames: AsyncGenerator<DecodedFrame> | undefined
    let pending: DecodedFrame | undefined
    let dispatched = 0
    let exhausted = false
    try {
      video = await openVideo(this.file)
      frames = readFrames(video)
      // AVC/MP4 的一个视频样本对应一个访问单元，使用样本表计数，其他封装保留未知进度。
      if ((await video.input.getFormat()) === MP4) {
        const track = await video.input.getPrimaryVideoTrack()
        if (track && (await track.getCodec()) === 'avc') {
          const stats = await track.computePacketStats()
          if (Number.isSafeInteger(stats.packetCount) && stats.packetCount > 0) this.total = stats.packetCount
        }
      }
      if (this.state === 'initializing') {
        for (let i = 0; i < this.settings.workers; i++) this.openWorker()
        this.notify()
      }
      while (this.state !== 'stopping' && this.state !== 'error') {
        if (this.state === 'initializing' && this.slots.every((slot) => slot.ready)) {
          this.state = 'running'
          this.notify()
          continue
        }
        if (exhausted && this.frames.length === dispatched) break
        const slot =
          this.state === 'running' && !exhausted
            ? this.slots.find((entry) => entry.ready && entry.index === null)
            : undefined
        if (!slot) {
          await new Promise<void>((resolve) => {
            this.wake = resolve
          })
          continue
        }
        if (!pending) {
          const next = await frames.next()
          if (next.done) {
            if (this.total !== null && this.total !== dispatched)
              throw new Error('解码帧数与视频样本表不一致')
            this.total = dispatched
            exhausted = true
            continue
          }
          pending = next.value
          // 解码等待期间可能发生暂停、终止或线程错误，重新检查状态。
          continue
        }
        slot.index = pending.index
        slot.worker.postMessage({ type: 'frame', taskId: this.id, frame: pending }, [pending.frame])
        pending = undefined
        dispatched++
      }
    } catch (error) {
      if (this.state !== 'stopping') {
        this.state = 'error'
        this.error = error instanceof Error ? error.message : String(error)
      }
    } finally {
      pending?.frame.close()
      this.closeWorkers()
      try {
        await frames?.return(undefined)
      } catch (error) {
        if (this.state !== 'stopping' && this.state !== 'error') {
          this.state = 'error'
          this.error = error instanceof Error ? error.message : String(error)
        }
      } finally {
        video?.input.dispose()
      }
      this.endedAt = performance.now()
      if (this.state !== 'error') this.state = this.state === 'stopping' ? 'stopped' : 'finished'
      this.notify()
    }
    return this.progress
  }
}
