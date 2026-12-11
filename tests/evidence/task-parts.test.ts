/** 有执行时限的验收环境使用关键帧分段；按原始像素、时间戳及编号复核全段覆盖。 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type Browser, chromium } from 'playwright-core'
import type { ViteDevServer } from 'vite'
import { createServer } from 'vite'
import { assert, test } from 'vitest'
import type { FrameEvidence } from '../../src/recognition/types'
import { localUrl } from '../browser-fixtures.ts'
import type { RecordingExpectation } from '../recording.ts'
import { expectedPath, recordingPath } from '../recording.ts'
import { type EvidenceManifest, recognitionVersions, type Segment } from './task-versions.ts'

declare const window: Window & { checkpointFrame(frame: FrameEvidence): Promise<void> }

test('按原片时间戳验证无损分段和识别证据', async () => {
  if (!process.env.EVIDENCE_DIR) throw new Error('请提供独立的临时检查目录')
  const directory = resolve(process.env.EVIDENCE_DIR)
  const operation = process.env.PARTS || 'prepare'
  const frameDir = resolve(directory, 'frames')
  const partDir = resolve(directory, 'parts')
  const manifest = resolve(directory, 'manifest.json')
  const fixture: RecordingExpectation = JSON.parse(readFileSync(expectedPath, 'utf8'))
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg'
  mkdirSync(frameDir, { recursive: true })
  mkdirSync(partDir, { recursive: true })
  assert.strictEqual(createHash('sha256').update(readFileSync(recordingPath)).digest('hex'), fixture.sha256)
  const { recognitionHash, ocrHash } = recognitionVersions()

  /** 解码视频并提取显示顺序下每帧像素哈希。
   * @param {string} path 本地录屏路径。
   * @returns {string[]} FFmpeg 素材帧的 MD5 列表。
   */
  function pixels(path: string) {
    const text = execFileSync(
      ffmpeg,
      ['-v', 'error', '-i', path, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-'],
      { encoding: 'utf8' },
    )
    return text
      .split('\n')
      .filter((line) => line && line[0] !== '#')
      .map((line) => line.slice(line.lastIndexOf(',') + 1).trim())
  }

  /** 原始帧证据在本地的唯一位置。
   * @param {number} index 原片索引。
   * @returns {string} JSON 文件路径。
   */
  function framePath(index: number) {
    return resolve(frameDir, `${String(index).padStart(6, '0')}.json`)
  }

  /** 使用产品解码器取原片每张显示帧的准确微秒时间戳，供项目回看。
   * @returns {Promise<number[]>} 按源帧索引排列的时间戳。
   */
  async function sourceTimestamps() {
    const server = await createServer({
      server: { host: '127.0.0.1', port: 0, hmr: false },
      logLevel: 'warn',
    })
    let browser: Browser | undefined
    try {
      await server.listen()
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
      const page = await browser.newPage()
      await page.route('**/source-pts-test', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<input id="source" type="file">' }),
      )
      await page.goto(new URL('source-pts-test', localUrl(server)).href)
      await page.locator('#source').setInputFiles(recordingPath)
      return await page.evaluate(async () => {
        const { openVideo, readFrames } = await import('/src/video.ts')
        const file = document.querySelector<HTMLInputElement>('#source')?.files?.[0]
        if (!file) throw new Error('文件输入框缺少测试素材')
        const source = await openVideo(file)
        const pts = []
        try {
          for await (const frame of readFrames(source)) {
            if (frame.index !== pts.length) throw new Error('原片显示帧号不连续')
            pts.push(frame.timestampUs)
            frame.frame.close()
          }
        } finally {
          source.input.dispose()
        }
        return pts
      })
    } finally {
      await browser?.close()
      await server.close()
    }
  }

  /** 按已有关键帧复制视频样本，并在保存清单前逐帧验证像素和时间戳。
   * @returns {Promise<void>} 临时目录中已生成可独立验证的分段。
   */
  async function prepareParts() {
    if (existsSync(manifest)) {
      const previous: EvidenceManifest = JSON.parse(readFileSync(manifest, 'utf8'))
      assert.strictEqual(previous.sha256, fixture.sha256, '请为新录屏使用新的检查目录')
      assert.strictEqual(
        previous.recognitionHash,
        recognitionHash,
        '识别实现或资源已变化，请为新版本使用新的检查目录',
      )
    } else {
      assert.strictEqual(readdirSync(frameDir).length, 0, '已有证据缺少来源清单，请改用空目录')
    }
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-y',
      '-i',
      recordingPath,
      '-map',
      '0:v:0',
      '-c:v',
      'copy',
      '-f',
      'segment',
      '-segment_time',
      '8',
      '-reset_timestamps',
      '1',
      resolve(partDir, '%03d.mp4'),
    ])
    const original = pixels(recordingPath)
    const timestamps = await sourceTimestamps()
    assert.strictEqual(timestamps.length, original.length)
    const parts = []
    let offset = 0
    for (const filename of readdirSync(partDir)
      .filter((f) => f.endsWith('.mp4'))
      .sort()) {
      const frames = pixels(resolve(partDir, filename))
      assert.deepEqual(frames, original.slice(offset, offset + frames.length), '分段解码像素与原视频不一致')
      parts.push({ filename, offset, count: frames.length })
      offset += frames.length
    }
    assert.strictEqual(offset, original.length)
    writeFileSync(
      manifest,
      JSON.stringify({
        sha256: fixture.sha256,
        recognitionHash,
        ocrHash,
        timestamps,
        parts,
      } satisfies EvidenceManifest),
    )
    console.log('已核对原片及各分段所有解码帧的像素哈希', offset, parts)
  }

  /** 在同一浏览器中顺序识别若干片段，每条证据独立写入并替换临时文件。
   * @param {import('vite').ViteDevServer} server 提供正式识别入口的开发服务。
   * @param {number[]} selected 待验证的分段编号。
   * @param {{filename:string, offset:number, count:number}[]} parts 无损分段及其原片偏移。
   * @param {number[]} timestamps 产品解码器读取的原片显示时间戳。
   * @returns {Promise<void>} 选中片段的每一帧都已返回并落盘。
   */
  async function recognizeParts(
    server: ViteDevServer,
    selected: number[],
    parts: Segment[],
    timestamps: number[],
  ) {
    let browser: Browser | undefined
    try {
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--disable-gpu'] })
      const page = await browser.newPage()
      page.on('pageerror', (error) => console.error(error.message))
      await page.route('**/segment-test', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<input id="segment-input" type="file">' }),
      )
      await page.goto(new URL('segment-test', localUrl(server)).href)
      let part: Segment
      let anchoredTimestamp: number | undefined
      let seen: Set<number>
      await page.exposeFunction('checkpointFrame', (frame: FrameEvidence) => {
        assert.ok(
          Number.isInteger(frame.index) &&
            frame.index >= 0 &&
            frame.index < part.count &&
            !seen.has(frame.index),
        )
        const index = part.offset + frame.index
        const timestampUs = timestamps[index]
        const offset = frame.timestampUs - timestampUs
        anchoredTimestamp ??= offset
        assert.ok(Math.abs(offset - anchoredTimestamp) <= 2, '分段证据时间戳和原始 PTS 不一致')
        const path = framePath(index)
        writeFileSync(`${path}.tmp`, JSON.stringify({ ...frame, index, timestampUs }))
        renameSync(`${path}.tmp`, path)
        seen.add(frame.index)
        if (seen.size % 48 === 0) console.log('分段', part.filename, '已完成', seen.size, '/', part.count)
      })
      for (const number of selected) {
        assert.ok(Number.isInteger(number) && parts[number])
        part = parts[number]
        if (Array.from({ length: part.count }, (_, i) => framePath(part.offset + i)).every(existsSync)) {
          console.log('已有完整分段', number)
          continue
        }
        anchoredTimestamp = undefined
        seen = new Set()
        await page.locator('#segment-input').setInputFiles(resolve(partDir, part.filename))
        // 正式任务流程中的暂停/继续与结果回传均由真实 Worker 触发。
        const result = await page.evaluate(
          async (requestedWorkers) => {
            const { loadCatalog } = await import('/src/catalog.ts')
            const { RecognitionTask } = await import('/src/tasks/scheduler.ts')
            const { loadSettings } = await import('/src/tasks/settings.ts')
            const catalog = await loadCatalog()
            const file = document.querySelector<HTMLInputElement>('#segment-input')?.files?.[0]
            if (!file) throw new Error('文件输入框缺少测试素材')
            const settings = {
              ...loadSettings(),
              workers: Math.min(navigator.hardwareConcurrency || 1, requestedWorkers),
            }
            let requested = false
            let pausedCount = -1
            let resumedCount = -1
            const writes: Promise<void>[] = []
            const task = new RecognitionTask(crypto.randomUUID(), file, catalog, settings, (p, frame) => {
              if (frame) writes.push(window.checkpointFrame(frame))
              if (frame && p.completed === 4 && !requested) {
                requested = true
                task.pause()
              }
              if (p.status === 'paused' && pausedCount < 0) {
                pausedCount = p.completed
                setTimeout(() => {
                  resumedCount = task.frames.length
                  task.resume()
                }, 100)
              }
            })
            const progress = await task.run()
            await Promise.all(writes)
            return { progress, pausedCount, resumedCount }
          },
          Number(process.env.TEST_WORKERS || 4),
        )
        assert.strictEqual(result.progress.status, 'finished', result.progress.error)
        assert.strictEqual(result.progress.completed, part.count)
        assert.strictEqual(result.pausedCount, result.resumedCount)
        assert.ok(result.pausedCount >= 4)
        assert.strictEqual(seen.size, part.count)
        console.log('分段完成', number, result)
      }
    } finally {
      await browser?.close()
    }
  }

  /** 复用生产聚合规则读取记录，最终验收要求所有帧均唯一且分类计数一致。
   * @param {import('vite').ViteDevServer} server 提供正式聚合实现的开发服务。
   * @param {number[]} timestamps 原片时间戳。
   * @param {boolean} final 是否执行完整性和期望值断言。
   * @returns {Promise<void>} 输出进度或整段验收结果。
   */
  async function summarize(server: ViteDevServer, timestamps: number[], final: boolean) {
    const { deriveResults, exportLit } = (await server.ssrLoadModule(
      '/src/tasks/results.ts',
    )) as typeof import('../../src/tasks/results')
    const { defaultThresholds } = await server.ssrLoadModule('/src/tasks/settings.ts')
    const sha = JSON.parse(readFileSync('public/catalog/current.json', 'utf8')).sha
    const catalog: import('../../src/catalog').Catalog = JSON.parse(
      readFileSync(`public/catalog/${sha}/catalog.json`, 'utf8'),
    )
    const frames = timestamps.flatMap((timestampUs, index) => {
      if (!final && !existsSync(framePath(index))) return []
      const frame: FrameEvidence = JSON.parse(readFileSync(framePath(index), 'utf8'))
      assert.strictEqual(frame.index, index)
      assert.strictEqual(frame.timestampUs, timestampUs, '证据时间戳偏离原视频解码结果')
      return [frame]
    })
    if (final) {
      assert.strictEqual(frames.length, 1838)
      assert.strictEqual(readdirSync(frameDir).filter((file) => file.endsWith('.json')).length, frames.length)
    }
    if (process.env.FRAMES_OUTPUT) writeFileSync(process.env.FRAMES_OUTPUT, JSON.stringify(frames))
    const { items } = exportLit(deriveResults(frames, catalog, defaultThresholds), catalog)
    const counts = Object.fromEntries(
      catalog.categories.map((c) => [c.name, items.filter((i) => i.category === c.name).length]),
    )
    const lineCount = frames.reduce((total, frame) => total + frame.lines.length, 0)
    const expected = Object.fromEntries(
      fixture.categories
        .filter((category) => category.compareLitCount)
        .map((category) => [category.name, category.lit]),
    )
    console.log({ frames: frames.length, lineCount, thresholds: defaultThresholds, actual: counts, expected })
    if (final)
      for (const [name, count] of Object.entries(expected)) assert.strictEqual(counts[name], count, name)
  }

  if (operation === 'prepare') {
    await prepareParts()
  } else {
    const {
      sha256,
      recognitionHash: storedHash,
      timestamps,
      parts,
    }: EvidenceManifest = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.strictEqual(sha256, fixture.sha256)
    assert.strictEqual(storedHash, recognitionHash, '请在新目录复跑当前版本的识别用例')
    const final = operation === 'summary'
    const selected = final || operation === 'progress' ? [] : operation.split(',').map(Number)
    const server = await createServer({
      server: { host: '127.0.0.1', port: 0, hmr: false },
      logLevel: 'warn',
    })
    try {
      await server.listen()
      if (selected.length) await recognizeParts(server, selected, parts, timestamps)
      else await summarize(server, timestamps, final)
    } finally {
      await server.close()
    }
  }
})
