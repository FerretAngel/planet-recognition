/** Chromium 中使用真实解码与 Worker 消息通道，注入丢包、过期回包、挂起及停止信号。 */

import { assert } from 'vitest'
import type { DecodedFrame } from '../src/video'
import { localUrl } from './browser-fixtures.ts'

/** 消息通道故障注入用到的调度请求字段。 */
type WorkerRequest = { type: 'init'; taskId: string } | { type: 'frame'; taskId: string; frame: DecodedFrame }
declare const window: Window & Pick<typeof globalThis, 'Worker'> & { deliverStale?: () => void }

/** 作为测试 Worker 脚本独立运行，在真实消息和转移通道中注入指定故障。
 * @param {MessageEvent} event 携带任务、帧及本轮故障场景。
 * @returns {void} 回传受控的结果、重复消息、错误，或有意保留等待。
 */
function workerMessage({ data }: MessageEvent<WorkerRequest & { mode: string; serial: number }>) {
  const { mode, serial, type, taskId } = data
  if (type === 'init') {
    if (mode === 'worker-init-error') throw new Error('注入模块初始化异常')
    if (mode === 'init-timeout' || mode === 'init-stop' || (mode === 'retry-stop' && serial > 1)) return
    self.postMessage({ type: 'ready', taskId })
    return
  }
  const { frame } = data
  const result = {
    type: 'result',
    taskId,
    frame: { index: frame.index, timestampUs: frame.timestampUs, lines: [] },
  }
  frame.frame.close()
  if (frame.index === 1) {
    if (mode === 'worker-error') {
      self.postMessage({ type: 'error', taskId, error: '注入识别异常' })
      return
    }
    if (mode === 'wrong-pts') result.frame.timestampUs++
    const ignoreFirst = serial === 1 && (mode === 'retry' || mode === 'retry-stop')
    if (mode === 'frame-stop' || mode === 'frame-timeout' || ignoreFirst) return
  }
  self.postMessage({ ...result, taskId: 'old-task' })
  self.postMessage(result)
  self.postMessage(result)
}

/** 以独立页面运行一个故障场景，记录每次分发及最后的资源状态。
 * @param {import('playwright-core').Browser} browser 已启动的 Chromium。
 * @param {import('vite').ViteDevServer} server 场景使用的本地服务。
 * @param {string} clip 三帧视频路径。
 * @param {string} scenario 指定真实 OCR 或消息通道中注入的错误。
 * @returns {Promise<object>} 任务结果、分发记录、重试提示和资源自检。
 */
export async function runCase(
  browser: import('playwright-core').Browser,
  server: import('vite').ViteDevServer,
  clip: string,
  scenario: string,
) {
  const page = await browser.newPage()
  try {
    await page.route('**/recovery-case', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<input type="file">' }),
    )
    await page.goto(new URL('recovery-case', localUrl(server)).href)
    await page.locator('input').setInputFiles(clip)
    return await page.evaluate(
      async ({ mode, stubSource }) => {
        const { RecognitionTask } = await import('/src/tasks/scheduler.ts')
        const { openVideo } = await import('/src/video.ts')
        const { loadCatalog } = await import('/src/catalog.ts')
        const catalog = await loadCatalog()
        const file = document.querySelector<HTMLInputElement>('input')?.files?.[0]
        if (!file) throw new Error('文件输入框缺少测试素材')
        const sampleVideo = await openVideo(file)
        const inputPrototype = Object.getPrototypeOf(sampleVideo.input)
        const trackPrototype = Object.getPrototypeOf(await sampleVideo.input.getPrimaryVideoTrack())
        const sinkPrototype = Object.getPrototypeOf(sampleVideo.sink)
        sampleVideo.input.dispose()
        const nativeTimeout = window.setTimeout.bind(window)
        const attempts: { index: number; timestampUs: number; pixels: string; serial: number }[] = []
        const previews: [number, number][] = []
        const originals: VideoFrame[] = []
        let replacements = 0
        let terminated = 0
        let late = 0
        let recovery: string | undefined
        let interruptedAt: number | undefined
        let disposalCount = 0
        let task: InstanceType<typeof RecognitionTask>
        let staleSpeed = false
        let resumeSample: boolean | 'scheduled' | undefined
        const realDispose = inputPrototype.dispose
        inputPrototype.dispose = function () {
          disposalCount++
          return realDispose.call(this)
        }
        /** 在受测阶段进入等待后停止任务。
         * @returns {void} 记录用户停止时刻。
         */
        function stopSoon() {
          nativeTimeout(() => {
            interruptedAt = performance.now()
            task.stop()
          }, 10)
        }
        if (mode.startsWith('open-')) {
          inputPrototype.getPrimaryVideoTrack = () => {
            if (mode === 'open-stop') stopSoon()
            return new Promise(() => {})
          }
        }
        if (mode.startsWith('stats-')) {
          trackPrototype.computePacketStats = () => {
            if (mode === 'stats-stop') stopSoon()
            return new Promise(() => {})
          }
        }
        if (mode.startsWith('decode-')) {
          sinkPrototype.samples = async function* () {
            if (mode === 'decode-stop') stopSoon()
            await new Promise(() => {})
          }
        }
        if (mode !== 'real') {
          // 缩短生产的前台期限，场景无需占用数分钟；其余浏览器定时器按真实时钟运行。
          window.setTimeout = (fn, delay, ...args) =>
            nativeTimeout(fn, delay === 120_000 || delay === 30_000 ? 350 : delay, ...args)
          const url = URL.createObjectURL(new Blob([stubSource], { type: 'text/javascript' }))
          const OriginalWorker = window.Worker
          window.Worker = class extends OriginalWorker {
            serial = ++replacements
            constructor() {
              super(url)
            }
            postMessage(message: WorkerRequest, transfer: Transferable[] | StructuredSerializeOptions = []) {
              if (message.type === 'init') {
                if (mode === 'init-stop' || (mode === 'retry-stop' && this.serial > 1)) stopSoon()
              } else {
                const { index, timestampUs, frame } = message.frame
                const canvas = new OffscreenCanvas(8, 8)
                const ctx = canvas.getContext('2d')
                if (!ctx) throw new Error('无法取得测试画布的 2D 上下文')
                ctx.drawImage(frame, 0, 0, 8, 8)
                const pixels = [...ctx.getImageData(0, 0, 8, 8).data].join(',')
                attempts.push({ index, timestampUs, pixels, serial: this.serial })
                if (index === 1 && mode === 'frame-stop') stopSoon()
                if (index === 1 && mode === 'retry' && this.serial === 1) {
                  // 模拟已进入旧线程事件队列、在线程被替换后才投递的消息和错误。
                  if (!this.onmessage || !this.onerror) throw new Error('旧线程缺少消息或错误处理函数')
                  const stale = this.onmessage.bind(this)
                  const staleError = this.onerror.bind(this)
                  window.deliverStale = () => {
                    late++
                    stale(
                      new MessageEvent('message', {
                        data: {
                          taskId: message.taskId,
                          type: 'result',
                          frame: { index, timestampUs, lines: [] },
                        },
                      }),
                    )
                    staleError(new ErrorEvent('error', { message: '旧线程异常' }))
                  }
                }
                if (this.serial > 1 && window.deliverStale) {
                  window.deliverStale()
                  window.deliverStale = undefined
                }
              }
              super.postMessage(
                { ...message, mode, serial: this.serial },
                Array.isArray(transfer) ? { transfer } : transfer,
              )
            }
            terminate() {
              terminated++
              super.terminate()
            }
          }
        }
        task = new RecognitionTask(
          'current-task',
          file,
          catalog,
          { workers: 1, high: 0.65, low: 0.5 },
          (progress, frame) => {
            recovery ||= progress.recovery
            if (progress.recovery || ['paused', 'pausing', 'initializing'].includes(progress.status)) {
              staleSpeed ||= progress.fps !== undefined || progress.remainingMs !== undefined
            }
            if (mode === 'resume' && frame && progress.completed === 1) task.pause()
            if (mode === 'resume' && progress.status === 'paused' && !resumeSample) {
              resumeSample = 'scheduled'
              nativeTimeout(() => {
                task.resume()
                resumeSample = task.progress.fps === undefined && task.progress.remainingMs === undefined
              }, 75)
            }
            if (mode === 'pause-stop' && progress.status === 'running' && progress.completed === 1)
              task.pause()
            if (mode === 'pause-stop' && progress.status === 'paused') stopSoon()
          },
          (source) => {
            if (source.frame.displayWidth <= 0) throw new Error('预览取得了失效的 VideoFrame')
            previews.push([source.index, source.timestampUs])
            originals.push(source.frame)
          },
        )
        const progress = await task.run()
        const releasedAt = performance.now()
        // 原始句柄在重试、完成、失败与停止之后都应不可再次克隆。
        const closed = originals.every((frame) => {
          try {
            frame.clone().close()
            return false
          } catch {
            return true
          }
        })
        return {
          progress,
          attempts,
          previews,
          replacements,
          terminated,
          recovery,
          late,
          closed,
          disposalCount,
          staleSpeed,
          resumeSample,
          stopMs: interruptedAt === undefined ? null : releasedAt - interruptedAt,
          frames: task.frames.map((frame) => [frame.index, frame.timestampUs]),
          lines: task.frames.flatMap((frame) => frame.lines),
        }
      },
      { mode: scenario, stubSource: `self.onmessage = ${workerMessage.toString()}` },
    )
  } finally {
    await page.close()
  }
}

/** 验证任务结束后的帧、消息、重试与资源释放。
 * @param {object} result 浏览器返回的任务观测记录。
 * @param {string} scenario 测试场景。
 * @param {string} status 预期任务终态。
 * @param {number} count 预期完成帧数。
 * @returns {void} 与预期不符时抛出断言错误。
 */
export function assertRecovery(
  result: Awaited<ReturnType<typeof runCase>>,
  scenario: string,
  status: string,
  count: number,
) {
  assert.strictEqual(result.progress.status, status, `${scenario}: ${result.progress.error}`)
  assert.strictEqual(result.progress.completed, count)
  assert.strictEqual(result.progress.workers, 0)
  assert.deepEqual(
    result.frames.map(([index]) => index),
    Array.from({ length: count }, (_, i) => i),
  )
  assert.strictEqual(result.closed, true)
  assert.strictEqual(result.staleSpeed, false)
  if (scenario === 'resume') assert.strictEqual(result.resumeSample, true)
  assert.ok(result.disposalCount > 0)
  assert.strictEqual(result.replacements, result.terminated)
  if (status === 'stopped')
    assert.ok(
      result.stopMs !== null && result.stopMs >= 0 && result.stopMs < 200,
      `停止未及时中断：${result.stopMs}`,
    )
  if (scenario === 'retry' || scenario === 'frame-timeout') {
    const two = result.attempts.filter((frame) => frame.index === 1)
    assert.strictEqual(two.length, 2)
    assert.strictEqual(two[0].timestampUs, two[1].timestampUs)
    assert.strictEqual(two[0].pixels, two[1].pixels)
    assert.notStrictEqual(two[0].serial, two[1].serial)
    assert.strictEqual(result.previews.filter(([index]) => index === 1).length, 1)
    assert.match(result.recovery ?? '', /重试/)
  }
  if (scenario === 'retry') assert.strictEqual(result.late, 1)
  if (status === 'finished') {
    assert.ok((result.progress.fps ?? 0) > 0)
    assert.strictEqual(result.progress.remainingMs, 0)
    assert.deepEqual(result.previews, result.frames)
  }
}
