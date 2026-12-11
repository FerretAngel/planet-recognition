/** 通过正式 Worker 池完成整段录屏，对照独立的首帧人工期望并检查暂停/继续。 */

import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { assert } from 'vitest'
import type { Catalog } from '../../src/catalog'
import type { FrameEvidence } from '../../src/recognition/types'
import type { TaskSettings } from '../../src/tasks/settings'
import { localUrl, serve, test } from '../browser-fixtures.ts'
import type { RecordingExpectation } from '../recording.ts'
import { expectedPath, recordingPath } from '../recording.ts'

declare const window: Window & {
  measuredTask: { frames: FrameEvidence[]; catalog: Catalog; settings: TaskSettings }
}

test('整段录屏可暂停并恢复，收集数量与人工标注一致', { timeout: 3_600_000 }, async ({ browser }) => {
  const fixture: RecordingExpectation = JSON.parse(await readFile(expectedPath, 'utf8'))
  assert.strictEqual(
    createHash('sha256')
      .update(await readFile(recordingPath))
      .digest('hex'),
    fixture.sha256,
  )
  const server = await serve()
  const page = await browser.newPage()
  page.on('pageerror', (error) => console.error(error))
  page.on('console', (message) => {
    if (message.text().startsWith('识别进度')) console.log(message.text())
  })
  await page.goto(localUrl(server))
  await page.evaluate(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.id = 'full-run-video'
    document.body.append(input)
  })
  await page.locator('#full-run-video').setInputFiles(recordingPath)
  const result = await page.evaluate(
    async (workers) => {
      const { loadCatalog } = await import('/src/catalog.ts')
      const { RecognitionTask } = await import('/src/tasks/scheduler.ts')
      const { loadSettings } = await import('/src/tasks/settings.ts')
      const file = document.querySelector<HTMLInputElement>('#full-run-video')?.files?.[0]
      if (!file) throw new Error('文件输入框缺少测试素材')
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
  if (process.env.FRAMES_OUTPUT) {
    const output = await open(process.env.FRAMES_OUTPUT, 'w')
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
  assert.strictEqual(result.progress.completed, 1838)
  for (const category of fixture.categories.filter((c) => c.compareLitCount)) {
    assert.strictEqual(counts[category.name], category.lit, category.name)
  }
})
