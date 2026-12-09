/** Chromium 中使用真实解码与 Worker 消息通道，注入丢包、过期回包、挂起及停止信号。 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const directory = await mkdtemp(join(tmpdir(), 'planet-recovery-'))
const clip = join(directory, 'three.mp4')
const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'warn' })
let browser

/** 作为测试 Worker 脚本独立运行，在真实消息和转移通道中注入指定故障。
 * @param {MessageEvent} event 携带任务、帧及本轮故障场景。
 * @returns {void} 回传受控的结果、重复消息、错误，或有意保留等待。
 */
function workerMessage({ data }) {
  const { mode, serial, type, taskId, frame } = data
  if (type === 'init') {
    if (mode === 'worker-init-error') throw new Error('注入模块初始化异常')
    if (mode === 'init-timeout' || mode === 'init-stop' || (mode === 'retry-stop' && serial > 1)) return
    self.postMessage({ type: 'ready', taskId })
    return
  }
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
 * @param {string} scenario 指定真实 OCR 或消息通道中注入的错误。
 * @returns {Promise<object>} 任务结果、分发记录、重试提示和资源自检。
 */
async function runCase(browser, scenario) {
  const page = await browser.newPage()
  try {
    await page.route('**/recovery-case', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<input type="file">' }),
    )
    await page.goto(new URL('recovery-case', server.resolvedUrls.local[0]).href)
    await page.locator('input').setInputFiles(clip)
    return await page.evaluate(
      async ({ mode, stubSource }) => {
        const { RecognitionTask } = await import('/src/tasks/scheduler.ts')
        const { openVideo } = await import('/src/video.ts')
        const { loadCatalog } = await import('/src/catalog.ts')
        const catalog = await loadCatalog()
        const file = document.querySelector('input').files[0]
        const sampleVideo = await openVideo(file)
        const inputPrototype = Object.getPrototypeOf(sampleVideo.input)
        const trackPrototype = Object.getPrototypeOf(await sampleVideo.input.getPrimaryVideoTrack())
        const sinkPrototype = Object.getPrototypeOf(sampleVideo.sink)
        sampleVideo.input.dispose()
        const nativeTimeout = window.setTimeout.bind(window)
        const attempts = []
        const previews = []
        const originals = []
        let replacements = 0
        let terminated = 0
        let late = 0
        let recovery
        let interruptedAt
        let releasedAt
        let disposalCount = 0
        let task
        let staleSpeed = false
        let resumeSample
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
            postMessage(message, transfer = []) {
              if (message.type === 'init') {
                if (mode === 'init-stop' || (mode === 'retry-stop' && this.serial > 1)) stopSoon()
              } else {
                const { index, timestampUs, frame } = message.frame
                const canvas = new OffscreenCanvas(8, 8)
                const ctx = canvas.getContext('2d')
                ctx.drawImage(frame, 0, 0, 8, 8)
                const pixels = [...ctx.getImageData(0, 0, 8, 8).data].join(',')
                attempts.push({ index, timestampUs, pixels, serial: this.serial })
                if (index === 1 && mode === 'frame-stop') stopSoon()
                if (index === 1 && mode === 'retry' && this.serial === 1) {
                  // 模拟已进入旧线程事件队列、在线程被替换后才投递的消息和错误。
                  const stale = this.onmessage.bind(this)
                  const staleError = this.onerror.bind(this)
                  window.deliverStale = () => {
                    late++
                    stale({
                      data: {
                        taskId: message.taskId,
                        type: 'result',
                        frame: { index, timestampUs, lines: [] },
                      },
                    })
                    staleError({ message: '旧线程异常' })
                  }
                }
                if (this.serial > 1 && window.deliverStale) {
                  window.deliverStale()
                  window.deliverStale = undefined
                }
              }
              super.postMessage({ ...message, mode, serial: this.serial }, transfer)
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
        releasedAt = performance.now()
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

try {
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v',
    'error',
    '-ss',
    '62.33',
    '-i',
    'input/PixPin_2026-12-08_16-49-03.mp4',
    '-an',
    '-frames:v',
    '3',
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '14',
    clip,
  ])
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--disable-gpu'] })
  const scenarios = {
    retry: ['finished', 3],
    resume: ['finished', 3],
    'worker-init-error': ['error', 0],
    'stats-timeout': ['error', 0],
    'stats-stop': ['stopped', 0],
    'frame-timeout': ['error', 1],
    'worker-error': ['error', 1],
    'wrong-pts': ['error', 1],
    'init-timeout': ['error', 0],
    'open-timeout': ['error', 0],
    'decode-timeout': ['error', 0],
    'init-stop': ['stopped', 0],
    'open-stop': ['stopped', 0],
    'decode-stop': ['stopped', 0],
    'frame-stop': ['stopped', 1],
    'retry-stop': ['stopped', 1],
    'pause-stop': ['stopped', 1],
    real: ['finished', 3],
  }
  for (const [scenario, [status, count]] of Object.entries(scenarios)) {
    const result = await runCase(browser, scenario)
    assert.equal(result.progress.status, status, scenario + ': ' + result.progress.error)
    assert.equal(result.progress.completed, count)
    assert.equal(result.progress.workers, 0)
    assert.deepEqual(
      result.frames.map(([index]) => index),
      Array.from({ length: count }, (_, i) => i),
    )
    assert.equal(result.closed, true)
    assert.equal(result.staleSpeed, false)
    if (scenario === 'resume') assert.equal(result.resumeSample, true)
    assert.ok(result.disposalCount > 0)
    assert.equal(result.replacements, result.terminated)
    if (status === 'stopped')
      assert.ok(result.stopMs >= 0 && result.stopMs < 200, '停止未及时中断：' + result.stopMs)
    if (scenario === 'retry' || scenario === 'frame-timeout') {
      const two = result.attempts.filter((frame) => frame.index === 1)
      assert.equal(two.length, 2)
      assert.equal(two[0].timestampUs, two[1].timestampUs)
      assert.equal(two[0].pixels, two[1].pixels)
      assert.notEqual(two[0].serial, two[1].serial)
      assert.equal(result.previews.filter(([index]) => index === 1).length, 1)
      assert.match(result.recovery, /重试/)
    }
    if (scenario === 'retry') assert.equal(result.late, 1)
    if (status === 'finished') {
      assert.ok(result.progress.fps > 0)
      assert.equal(result.progress.remainingMs, 0)
      assert.deepEqual(result.previews, result.frames)
    }
    if (scenario === 'real') {
      assert.ok(
        result.lines.some((line) => line.candidateIds.includes(2010028) && line.icon.status === 'colored'),
      )
      assert.ok(
        result.lines.some(
          (line) => line.candidateIds.includes(2010031) && line.icon.status === 'low_saturation',
        ),
      )
    }
    console.log(scenario, status, count, result.progress.error || '')
  }
  const page = await browser.newPage()
  await page.route('**/visibility-test', (route) => route.fulfill({ contentType: 'text/html', body: '' }))
  await page.goto(new URL('visibility-test', server.resolvedUrls.local[0]).href)
  const visibility = await page.evaluate(async () => {
    const { foregroundTimeout, waitForForeground } = await import('/src/tasks/watchdog.ts')
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    let expired = false
    let hidden = false
    Object.defineProperty(document, 'hidden', { get: () => hidden })
    foregroundTimeout(
      100,
      () => {
        expired = true
      },
      170,
    )
    await delay(55)
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    await delay(165)
    const duringHidden = expired
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await delay(100)
    const duringGrace = expired
    await delay(110)
    // 不可取消的底层操作晚于 stop 返回资源，确保回收回调仍然执行。
    const controller = new AbortController()
    let cleaned = false
    const pending = waitForForeground(delay(60), {
      milliseconds: 100,
      signal: controller.signal,
      message: '超时',
      onLate: () => {
        cleaned = true
      },
    })
    controller.abort()
    await pending.catch(() => undefined)
    await delay(85)
    return { duringHidden, duringGrace, expired, cleaned }
  })
  assert.deepEqual(visibility, { duringHidden: false, duringGrace: false, expired: true, cleaned: true })
  console.log('隐藏、前台宽限与迟到资源清理通过')
} finally {
  await browser?.close()
  await server.close()
  await rm(directory, { recursive: true, force: true })
}
