/** 通过正式 Worker 池完成整段录屏，对照独立的首帧人工期望并检查暂停/继续。 */
import assert from 'node:assert/strict'
import { open, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const fixture = JSON.parse(await readFile('input/PixPin_2026-12-08_16-49-03.expected.json', 'utf8'))
const video = resolve('input', fixture.video)
assert.equal(
  createHash('sha256')
    .update(await readFile(video))
    .digest('hex'),
  fixture.sha256,
)
const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'warn' })
let browser
try {
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--disable-gpu'] })
  const page = await browser.newPage()
  page.on('pageerror', (error) => console.error(error))
  page.on('console', (message) => {
    if (message.text().startsWith('识别进度')) console.log(message.text())
  })
  await page.goto(server.resolvedUrls.local[0])
  await page.evaluate(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.id = 'full-run-video'
    document.body.append(input)
  })
  await page.locator('#full-run-video').setInputFiles(video)
  const result = await page.evaluate(
    async (workers) => {
      const { loadCatalog } = await import('/src/catalog.ts')
      const { RecognitionTask } = await import('/src/tasks/scheduler.ts')
      const { loadSettings } = await import('/src/tasks/settings.ts')
      const file = document.querySelector('#full-run-video').files[0]
      const catalog = await loadCatalog()
      const settings = {
        ...loadSettings(),
        workers: Math.min(workers, Math.max(1, navigator.hardwareConcurrency || 1)),
      }
      let pauseRequested = false,
        resumedAt = -1,
        pausedCount = -1
      const task = new RecognitionTask(crypto.randomUUID(), file, catalog, settings, (p) => {
        if (p.status === 'running' && p.completed === 4 && !pauseRequested) {
          pauseRequested = true
          task.pause()
        }
        if (p.status === 'paused' && pausedCount < 0) {
          pausedCount = p.completed
          setTimeout(() => {
            resumedAt = task.frames.length
            task.resume()
          }, 100)
        }
        if (p.completed && p.completed % 48 === 0 && p.status === 'running')
          console.log('识别进度', p.completed, p.elapsedMs)
      })
      const progress = await task.run()
      if (progress.status !== 'finished') throw new Error(progress.error || progress.status)
      const indices = task.frames.map((frame) => frame.index).sort((a, b) => a - b)
      if (pausedCount !== resumedAt || pausedCount < 4 || !indices.every((v, i) => i === v))
        throw new Error('帧顺序或暂停继续异常')
      window.measuredTask = { frames: task.frames, catalog, settings }
      return { progress, pausedCount, resumedAt }
    },
    Number(process.env.TEST_WORKERS || 3),
  )
  // 先保存原始证据，再进行独立汇总，便于复核任何差异。
  if (process.argv[2]) {
    const output = await open(process.argv[2], 'w')
    try {
      await output.write('[')
      for (let start = 0; start < result.progress.completed; start += 64) {
        const chunk = await page.evaluate(
          (offset) => JSON.stringify(window.measuredTask.frames.slice(offset, offset + 64)),
          start,
        )
        await output.write((start ? ',' : '') + chunk.slice(1, -1))
      }
      await output.write(']\n')
    } finally {
      await output.close()
    }
  }
  const counts = await page.evaluate(async () => {
    const { deriveResults, exportLit } = await import('/src/tasks/results.ts')
    const { frames, catalog, settings } = window.measuredTask
    const { items } = exportLit(deriveResults(frames, catalog, settings), catalog)
    return Object.fromEntries(
      catalog.categories.map((c) => [c.name, items.filter((item) => item.category === c.name).length]),
    )
  })
  console.log(JSON.stringify({ ...result, counts }, null, 2))
  assert.equal(result.progress.completed, 1838)
  for (const category of fixture.categories.filter(c => c.compareLitCount)) {
    assert.equal(counts[category.name], category.lit, category.name)
  }
} finally {
  await browser?.close()
  await server.close()
}
