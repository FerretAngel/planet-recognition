/** 对本地视频逐帧施加背压、调度独立识别线程并保留已完成的原始证据。 */

import { MP4 } from 'mediabunny'
import type { Catalog } from '../catalog'
import type { FrameEvidence } from '../recognition/types'
import { type DecodedFrame, type OpenedVideo, openVideo, readFrames, readImageFrame } from '../video'
import type { OcrEngine } from './ocr-engine'
import { maxWorkers, type TaskSettings, validThresholds } from './settings'
import { foregroundTimeout, waitForForeground } from './watchdog'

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
  /** 排除初始化和暂停后的平滑成功帧率。 */
  fps?: number
  /** 按最近的实际处理速度估算剩余毫秒。 */
  remainingMs?: number
  /** 当前正在恢复的线程和帧信息。 */
  recovery?: string
}

/** 池内一个工作线程同一时间最多持有一帧。 */
interface Slot {
  /** 该槽位在本次素材内的稳定编号。 */
  number: number
  /** 将当前帧交回后释放，不再接收新帧。 */
  retiring?: boolean
  /** 当前真正使用的后端，就绪前未知。 */
  provider?: OcrEngine['provider']
  /** 原生工作线程。 */
  worker?: Worker
  /** 切回页面后核对同一在途帧的额外期限。 */
  restoreCancel?: () => void
  /** 初始化是否结束。 */
  ready: boolean
  /** 线程使用克隆句柄，原始像素保留至本帧完成或终止。 */
  current?: DecodedFrame
  /** 本帧是否已经更换线程重试。 */
  retried: boolean
  /** 当前初始化或识别期限的取消函数。 */
  cancel?: () => void
}

/** 断点续跑和线程配额提供的执行环境。 */
interface ExecutionOptions {
  /** 已持久化的帧号，包括乱序完成的帧。 */
  completed?: number[]
  /** 在已有的调度 Worker 内顺序运行解码与 OCR。 */
  inline?: boolean
}

/** 一次任务的调度器；停止后保留 frames，后续任务创建新实例。 */
export class RecognitionTask {
  /** 新任务启动时冻结的参数快照。 */
  readonly settings: Readonly<TaskSettings>
  /** 按实际返回顺序累积的所有完成帧，顺序由 index 还原。 */
  readonly frames: FrameEvidence[] = []
  private slots: Slot[] = []
  private nextNumber = 1
  private workerLimit: number
  private exhausted = false
  private inlineEngine?: OcrEngine
  private inlinePending?: Promise<void>
  /** 实际是否与调度器共用一个线程。 */
  inline: boolean
  private state: TaskStatus = 'initializing'
  private total: number | null = null
  private error?: string
  private startedAt = 0
  private endedAt = 0
  private abort = new AbortController()
  private completedIds = new Set<number>()
  private speed?: number
  private speedTime?: number
  private speedCount = 0
  private sampleStartCount = 0
  private wake?: () => void
  private result?: Promise<TaskProgress>

  /** 建立任务及不可变的参数快照。
   * @param {string} id 唯一任务标识。
   * @param {Blob} file 本地录屏。
   * @param {Catalog} catalog 固定 SHA 的词库。
   * @param {TaskSettings} settings 任务设置。
   * @param {Function} onProgress 进度及新证据通知。
   * @param {Function} onDispatch 帧第一次分发前同步借用该帧绘制预览，句柄由任务释放。
   * @param {string} kind 待处理的素材类型。
   * @param {ExecutionOptions} options 已保存的帧和本次分配的线程模式。
   */
  constructor(
    readonly id: string,
    private file: Blob,
    private catalog: Catalog,
    settings: TaskSettings,
    private onProgress: (progress: TaskProgress, frame?: FrameEvidence) => void,
    private onDispatch?: (frame: DecodedFrame) => void,
    private readonly kind: 'video' | 'image' = 'video',
    options: ExecutionOptions = {},
  ) {
    if (
      !validThresholds(settings) ||
      !Number.isInteger(settings.workers) ||
      settings.workers < 1 ||
      settings.workers > maxWorkers()
    ) {
      throw new Error('任务设置无效')
    }
    this.workerLimit = settings.workers
    this.inline = options.inline === true || typeof Worker === 'undefined'
    this.completedIds = new Set(options.completed)
    this.settings = Object.freeze({ ...settings })
  }

  /** 读取不可变的当前进度快照。
   * @returns {TaskProgress} 状态、时间、帧数与池大小。
   */
  get progress(): TaskProgress {
    const recovering = this.slots.find((slot) => slot.retried && slot.current)?.current
    const displaySpeed = this.state === 'running' || this.state === 'finished' ? this.speed : undefined
    let remainingMs: number | undefined
    if (this.state === 'finished') remainingMs = 0
    else if (displaySpeed && this.total !== null && this.frames.length - this.sampleStartCount >= 2) {
      remainingMs = Math.round((1000 * Math.max(0, this.total - this.completedIds.size)) / displaySpeed)
    }
    return {
      status: this.state,
      completed: this.completedIds.size,
      total: this.total,
      error: this.error,
      elapsedMs: this.startedAt ? Math.round((this.endedAt || performance.now()) - this.startedAt) : 0,
      workers: this.slots.filter((slot) => slot.ready && slot.current).length,
      fps: displaySpeed,
      remainingMs,
      recovery: recovering ? `正在更换线程重试第 ${recovering.index + 1} 帧` : undefined,
    }
  }

  /** 读取真实 OCR 槽位，编号在扩缩容和重试期间保持稳定。
   * @returns {Array} 当前识别槽位的编号、实际后端与状态。
   */
  get workerStates() {
    return this.slots.map((slot) => ({
      number: slot.number,
      provider: this.inline ? this.inlineEngine?.provider : slot.provider,
      status: slot.retiring
        ? '完成后退出'
        : slot.retried
          ? '恢复中'
          : !slot.ready
            ? '准备中'
            : slot.current
              ? '运行中'
              : '空闲',
    }))
  }

  /** 调整当前素材的并发。优先保留主槽位和忙碌槽位，多余在途帧返回后才释放。
   * @param {number} limit 允许同时使用的 OCR 子线程数。
   * @returns {void} 调整后的实际分配通过进度消息发布。
   */
  setWorkerLimit(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > maxWorkers() || this.workerLimit === limit) return
    this.workerLimit = limit
    this.resetSpeed()
    if (this.inline || !this.slots.length || this.abort.signal.aborted) return
    const remaining = this.total === null ? limit : this.total - this.completedIds.size
    const target = Math.min(limit, Math.max(1, remaining))
    const byPriority = [...this.slots].sort(
      (a, b) => Number(b.number === 1) - Number(a.number === 1) || Number(!!b.current) - Number(!!a.current),
    )
    for (const [index, slot] of byPriority.entries()) {
      slot.retiring = index >= target
      if (slot.retiring && !slot.current) this.releaseSlot(slot)
    }
    try {
      while (!this.exhausted && this.slots.length < target) this.openWorker()
      this.notify()
    } catch (error) {
      this.fail(`调整识别线程失败：${String(error)}`)
    }
  }

  /** 从任务池移除一个已腾空的子线程并撤销它的所有超时回调。
   * @param {Slot} slot 已交回在途帧的槽位。
   * @returns {void} 该槽位的迟到响应将被忽略。
   */
  private releaseSlot(slot: Slot): void {
    slot.cancel?.()
    slot.restoreCancel?.()
    slot.worker?.terminate()
    this.slots.splice(this.slots.indexOf(slot), 1)
  }

  /** 页面切回后核对仍在等待的原帧；正常完成会自动撤销本次宽限计时。
   * @returns {void} 发布最新进度，超时则替换一次无响应的子线程。
   */
  foreground(): void {
    const grace = Math.min(120_000, Math.max(15_000, (3000 * this.slots.length) / (this.speed || 1)))
    for (const slot of this.slots) {
      if (!slot.current || !slot.ready || slot.restoreCancel || slot.retried || !slot.worker) continue
      slot.restoreCancel = foregroundTimeout(grace, () => this.retryFrame(slot))
    }
    this.resetSpeed()
    this.notify()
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
    this.state = this.slots.some((slot) => slot.current) ? 'pausing' : 'paused'
    this.resetSpeed()
    this.notify()
  }

  /** 恢复已经暂停的任务。
   * @returns {void} 复用同一池和解码器。
   */
  resume(): void {
    if (this.state !== 'paused') return
    this.state = 'running'
    this.resetSpeed()
    this.notify()
  }

  /** 在用户已确认停止后中断推理并保留返回的证据。
   * @returns {void} run() 在释放解码器后返回最终状态。
   */
  stop(): void {
    if (this.state === 'finished' || this.state === 'stopped' || this.state === 'error') return
    this.state = 'stopping'
    this.abort.abort()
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
    for (const slot of this.slots) {
      slot.cancel?.()
      slot.restoreCancel?.()
      slot.worker?.terminate()
      slot.current?.frame.close()
    }
    this.slots = []
    const engine = this.inlineEngine
    this.inlineEngine = undefined
    // 正在运行的推理独占克隆句柄，会话只能在这次调用结束后释放。
    if (engine)
      void Promise.resolve(this.inlinePending)
        .then(() => engine.release())
        .catch(() => undefined)
  }

  /** 初始化、恢复、重试或前后台切换时重新采样，避免把无进展的等待纳入 ETA。
   * @returns {void} 下一次有效帧到达后才显示新的估算。
   */
  private resetSpeed(): void {
    const running =
      this.state === 'running' &&
      (typeof document === 'undefined' || !document.hidden) &&
      !this.slots.some((slot) => slot.retried)
    this.speedTime = running ? performance.now() : undefined
    this.sampleStartCount = this.speedCount = this.frames.length
    this.speed = undefined
  }

  /** 根据新返回的帧更新平滑速率，避免并发线程同时完成导致帧率跳变。
   * @returns {void} 更新供进度快照使用的估算。
   */
  private measureSpeed(): void {
    if (this.speedTime === undefined) return
    const time = performance.now()
    const elapsed = time - this.speedTime
    // 至少按一秒的窗口统计整个池；极短素材在最后一帧结算。
    if (elapsed <= 0 || (elapsed < 1000 && this.completedIds.size !== this.total)) return
    const rate = ((this.frames.length - this.speedCount) * 1000) / elapsed
    const weight = 1 - Math.exp(-elapsed / 5000)
    this.speed = this.speed === undefined ? rate : this.speed + weight * (rate - this.speed)
    this.speedTime = time
    this.speedCount = this.frames.length
  }

  /** 结束任务并打断正在等待的解码、就绪或回包，同时保留已确认的证据。
   * @param {string} message 失败原因。
   * @returns {void} 收尾由运行循环统一处理。
   */
  private fail(message: string): void {
    if (this.abort.signal.aborted) return
    this.state = 'error'
    this.error = message
    this.abort.abort()
    this.closeWorkers()
    this.notify()
  }

  /** 将一份可转移句柄交给线程，始终保留同一底层帧用于有限重试。
   * @param {Slot} slot 已就绪且分配了原始帧的线程。
   * @returns {void} 超时后替换一次线程，二次超时报告具体帧号。
   */
  private sendFrame(slot: Slot): void {
    const current = slot.current
    if (!current) throw new Error('识别槽位缺少待分发的帧')
    const worker = slot.worker
    if (worker) {
      const copy = current.frame.clone()
      try {
        worker.postMessage({ type: 'frame', taskId: this.id, frame: { ...current, frame: copy } }, [copy])
      } finally {
        copy.close()
      }
    } else {
      const engine = this.inlineEngine
      if (!engine) throw new Error('识别引擎尚未就绪')
      const provider = engine.provider
      const copy = current.frame.clone()
      this.inlinePending = engine
        .recognize({ ...current, frame: copy })
        .then((result) => {
          if (this.abort.signal.aborted) return
          if (provider !== this.inlineEngine?.provider) this.resetSpeed()
          this.acceptFrame(slot, result)
        })
        .catch((error) => this.fail(String(error)))
        .finally(() => copy.close())
    }
    slot.cancel = foregroundTimeout(120_000, () => this.retryFrame(slot))
  }

  /** 核对当前槽位，回收卡住的线程并给相同的原始帧一次重试机会。
   * @param {Slot} slot 仍在等待回包的槽位。
   * @returns {void} 更换子线程，单线程模式或重试耗尽则报告错误。
   */
  private retryFrame(slot: Slot): void {
    const current = slot.current
    if (!current || this.abort.signal.aborted || !this.slots.includes(slot)) return
    slot.cancel?.()
    slot.restoreCancel?.()
    slot.restoreCancel = undefined
    if (!slot.worker || slot.retried) {
      this.fail(
        `第 ${current.index + 1} 帧（${current.timestampUs} µs）${slot.retried ? '重试后仍' : ''}无响应`,
      )
      return
    }
    slot.retried = true
    this.resetSpeed()
    slot.worker.terminate()
    try {
      this.openWorker(slot)
      this.notify()
    } catch (error) {
      this.fail(`无法更换识别线程：${String(error)}`)
    }
  }

  /** 检查帧编号和时间戳，提交新的证据并让槽位可再次使用。
   * @param {Slot} slot 处理该帧的执行槽位。
   * @param {FrameEvidence} result 收到的帧证据。
   * @returns {void} 发布本帧进度并唤醒解码循环。
   */
  private acceptFrame(slot: Slot, result: FrameEvidence): void {
    if (this.completedIds.has(result?.index)) return
    if (
      !slot.current ||
      result?.index !== slot.current.index ||
      result.timestampUs !== slot.current.timestampUs ||
      !Array.isArray(result.lines)
    ) {
      this.fail('识别结果与所分发帧的编号或时间戳不一致')
      return
    }
    slot.cancel?.()
    slot.restoreCancel?.()
    slot.cancel = slot.restoreCancel = undefined
    slot.current.frame.close()
    slot.current = undefined
    const recovered = slot.retried
    slot.retried = false
    this.completedIds.add(result.index)
    this.frames.push(result)
    if (slot.retiring) this.releaseSlot(slot)
    if (recovered || slot.retiring) this.resetSpeed()
    else this.measureSpeed()
    if (this.state === 'pausing' && this.slots.every((entry) => !entry.current)) this.state = 'paused'
    this.notify(result)
  }

  /** 新建或替换一个线程，接收结果时核对线程身份及原帧的索引和时间戳。
   * @param {Slot} previous 待重试同一帧的旧槽位。
   * @returns {void} 初始化后的回包触发后续分发。
   */
  private openWorker(previous?: Slot): void {
    const worker = new Worker(new URL('./recognition.worker.ts', import.meta.url), { type: 'module' })
    const slot: Slot = previous ?? { number: this.nextNumber++, worker, ready: false, retried: false }
    slot.worker = worker
    slot.ready = false
    slot.provider = undefined
    if (!previous) this.slots.push(slot)
    /** 验证回调属于仍然活跃的线程实例，忽略迟到的老线程消息。
     * @returns {boolean} 该线程仍拥有本槽位。
     */
    const active = () => !this.abort.signal.aborted && slot.worker === worker && this.slots.includes(slot)
    slot.cancel = foregroundTimeout(120_000, () => {
      if (active()) this.fail(previous ? '替换后的识别线程初始化超时' : '识别线程初始化超时')
    })
    worker.onerror = (event) => {
      if (active()) this.fail(event.message || '识别 Worker 加载失败')
    }
    worker.onmessageerror = () => {
      if (active()) this.fail('识别 Worker 返回无法读取的消息')
    }
    worker.onmessage = ({ data }) => {
      if (!active() || data?.taskId !== this.id) return
      if (data.type === 'error') {
        this.fail(data.error || '识别线程报告错误')
        return
      }
      if (data.type === 'ready') {
        if (slot.ready) return
        slot.cancel?.()
        slot.ready = true
        slot.provider = data.provider
        this.resetSpeed()
        try {
          if (slot.current) this.sendFrame(slot)
        } catch (error) {
          this.fail(`分发重试帧失败：${String(error)}`)
          return
        }
        this.notify()
        return
      }
      if (data.type === 'result') {
        if (slot.provider !== data.provider) this.resetSpeed()
        slot.provider = data.provider
        this.acceptFrame(slot, data.frame)
      } else this.fail('识别线程返回未知消息')
    }
    worker.postMessage({
      type: 'init',
      taskId: this.id,
      catalog: this.catalog,
      preferGpu: slot.number === 1 && !previous,
    })
  }

  /** 仅在有可用消费者时拉取一帧，暂停期间最多保留一个尚未分发的解码帧。
   * @returns {Promise<TaskProgress>} 资源均已释放后的状态。
   */
  private async process(): Promise<TaskProgress> {
    this.startedAt = performance.now()
    /** 页面恢复时舍弃后台缓冲的速率，以新返回的证据重新估算。
     * @returns {void} 将最新进度通知页面。
     */
    const visibility = () => {
      this.resetSpeed()
      this.notify()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility)
    let video: OpenedVideo | undefined
    let frames: AsyncGenerator<DecodedFrame> | undefined
    let pending: DecodedFrame | undefined
    let dispatched = 0
    let startedInference = false
    try {
      if (this.abort.signal.aborted) throw new Error('任务已终止')
      const signal = this.abort.signal
      if (this.kind === 'image') {
        frames = readImageFrame(this.file)
        this.total = 1
      } else {
        video = await waitForForeground(openVideo(this.file, signal), {
          milliseconds: 30_000,
          message: '读取视频轨道超时',
          signal,
          onLate: (opened) => opened.input.dispose(),
        })
        frames = readFrames(video)
        // AVC 的一个视频样本对应一个访问单元，其余容器在解码结束时取得总数。
        const input = video.input
        /** 读取可验证的一帧一访问单元的视频样本总数。
         * @returns {Promise<number|null>} 样本数，或其他容器的未知帧数。
         */
        const countSamples = async () => {
          if ((await input.getFormat()) !== MP4) return null
          const track = await input.getPrimaryVideoTrack()
          if (!track || (await track.getCodec()) !== 'avc') return null
          const { packetCount } = await track.computePacketStats()
          return Number.isSafeInteger(packetCount) && packetCount > 0 ? packetCount : null
        }
        this.total = await waitForForeground(countSamples(), {
          milliseconds: 30_000,
          message: '读取视频帧数超时',
          signal,
        })
      }
      if (this.state === 'initializing') {
        if (!this.inline) {
          const remaining =
            this.total === null ? this.workerLimit : Math.max(1, this.total - this.completedIds.size)
          const count = Math.min(remaining, this.workerLimit)
          try {
            for (let i = 0; i < count; i++) this.openWorker()
          } catch (error) {
            // 部分浏览器暴露 Worker 构造器，但不允许在 Worker 中创建子线程。
            if (
              this.slots.length ||
              typeof document !== 'undefined' ||
              !(error instanceof DOMException && ['NotSupportedError', 'SecurityError'].includes(error.name))
            )
              throw error
            this.inline = true
          }
        }
        if (this.inline) {
          const loading = import('./ocr-engine').then((module) => module.createOcrEngine(this.catalog, true))
          this.inlineEngine = await waitForForeground(loading, {
            milliseconds: 120_000,
            message: '识别模型初始化超时',
            signal,
            onLate: (engine) => {
              void engine.release().catch(() => undefined)
            },
          })
          this.slots.push({ number: 1, ready: true, retried: false })
        }
        this.notify()
      }
      while (this.state !== 'stopping' && this.state !== 'error') {
        if (this.state === 'initializing' && this.slots.some((slot) => slot.ready)) {
          this.state = 'running'
          this.resetSpeed()
          this.notify()
          continue
        }
        if (this.exhausted && this.slots.every((entry) => !entry.current)) break
        const slot =
          this.state === 'running' && !this.exhausted
            ? this.slots.find((entry) => entry.ready && !entry.retiring && !entry.current)
            : undefined
        if (!slot) {
          await new Promise<void>((resolve) => {
            this.wake = resolve
          })
          continue
        }
        if (!pending) {
          const next = await waitForForeground(frames.next(), {
            milliseconds: 30_000,
            message: `解码第 ${dispatched + 1} 帧超时`,
            signal,
            onLate: (value) => {
              if (!value.done) value.value.frame.close()
            },
          })
          if (next.done) {
            if (this.total !== null && this.total !== dispatched)
              throw new Error('解码帧数与视频样本表不一致')
            if ([...this.completedIds].some((index) => index >= dispatched))
              throw new Error('已保存帧号与当前素材不一致')
            this.total = dispatched
            this.exhausted = true
            continue
          }
          if (this.completedIds.has(next.value.index)) {
            next.value.frame.close()
            dispatched++
            continue
          }
          pending = next.value
          // 解码等待期间可能发生暂停、终止或线程错误，重新检查状态。
          continue
        }
        // 断点前已保存的帧只需跳过，不计入本次推理采样时间。
        if (!startedInference) {
          startedInference = true
          this.resetSpeed()
        }
        slot.current = pending
        pending = undefined
        this.onDispatch?.(slot.current)
        if (this.abort.signal.aborted) break
        this.sendFrame(slot)
        dispatched++
        this.notify()
      }
    } catch (error) {
      if (this.state !== 'stopping') {
        this.state = 'error'
        this.error = error instanceof Error ? error.message : String(error)
      }
    } finally {
      this.abort.abort()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility)
      pending?.frame.close()
      this.closeWorkers()
      video?.input.dispose()
      // 卡住的 next() 可能推迟生成器 return()，底层输入已经中断，迟到帧由等待器关闭。
      void frames?.return(undefined).catch(() => undefined)
      this.endedAt = performance.now()
      if (this.state !== 'error') this.state = this.state === 'stopping' ? 'stopped' : 'finished'
      this.notify()
    }
    return this.progress
  }
}
