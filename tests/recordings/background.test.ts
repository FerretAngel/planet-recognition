/** 在独立 Chromium 配置中验证跨路由识别、线程面板以及真正关闭页面后的断点恢复。 */
import { assert } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { test, previewSite } from '../browser-fixtures.ts'
import { recordingPath } from '../recording.ts'

import type { ProjectAsset } from '../../src/projects/types'

/** 观察到的素材及其已提交的原片帧号。 */
type Checkpoint = { asset: ProjectAsset | undefined; indices: number[] }
declare const window: Window & Pick<typeof globalThis, 'Worker'> & { receivedFrames: number[] }

test.for([1, 2, 4])('使用 %i 个线程时跨项目处理并从检查点恢复', async (budget, { browser, folder }) => {
  const frameCount = budget === 4 ? 12 : 8
  const server = await previewSite()

  /** 在独立读事务中检查已提交的帧数，不依赖页面预览或 Worker 回包。
   * @param {import('playwright-core').Page} page 正在运行应用的页面。
   * @param {Function} ready 检查素材状态和已保存帧号。
   * @returns {Promise<object>} 符合目标的数据库快照。
   */
  async function waitForCheckpoint(
    page: import('playwright-core').Page,
    ready: (snapshot: Checkpoint) => boolean,
  ) {
    const deadline = Date.now() + 150_000
    while (Date.now() < deadline) {
      const snapshot = await page.evaluate(
        () =>
          new Promise<Checkpoint>((resolve, reject) => {
            const opened = indexedDB.open('planet-projects')
            opened.onerror = () => reject(opened.error)
            opened.onsuccess = () => {
              const db = opened.result
              const tx = db.transaction(['assets', 'frames'])
              const rows = tx.objectStore('assets').getAll()
              const keys = tx.objectStore('frames').getAllKeys()
              tx.oncomplete = () => {
                db.close()
                resolve({
                  asset: rows.result[0]?.asset,
                  indices: keys.result.map((key) => (key as IDBValidKey[])[2] as number),
                })
              }
              tx.onabort = () => {
                db.close()
                reject(tx.error)
              }
            }
          }),
      )
      if (snapshot.asset?.status === 'error') throw new Error(snapshot.asset.error)
      if (ready(snapshot)) return snapshot
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    throw new Error('等待识别检查点超时')
  }
  const clip = join(folder, '后台续跑.mp4')
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v',
    'error',
    '-ss',
    '62',
    '-i',
    recordingPath,
    '-frames:v',
    String(frameCount),
    '-an',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-movflags',
    '+faststart',
    clip,
  ])
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 390, height: 844 } })
  await context.addInitScript((limit) => {
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => limit })
    window.receivedFrames = []
    const Native = window.Worker
    window.Worker = class extends Native {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args)
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'project' && data.event.type === 'frame')
            window.receivedFrames.push(data.event.frame.index)
        })
      }
    }
    localStorage.setItem(
      'planet:recognition:settings',
      JSON.stringify({ workers: limit, high: 0.65, low: 0.5 }),
    )
  }, budget)
  let page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await page.goto(server.resolvedUrls!.local[0])
  const detail = page.getByLabel('选择视频或截图')
  await detail.waitFor({ state: 'attached', timeout: 75_000 })
  const firstProject = page.url()
  await page.getByRole('button', { name: '识别设置' }).click()
  const settings = page.getByRole('dialog')
  const thumbs = settings.getByRole('slider')
  assert.strictEqual(await thumbs.count(), 2)
  await thumbs.first().press('ArrowRight')
  await thumbs.last().press('ArrowLeft')
  await settings.getByRole('button', { name: '应用设置' }).click()
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('planet:recognition:settings')!))
  assert.strictEqual(stored.low, 0.51)
  assert.strictEqual(stored.high, 0.64)
  await detail.setInputFiles(clip)
  await page.getByRole('button', { name: '全部开始' }).click()
  await page.getByRole('button', { name: '查看后台任务' }).click()
  const panel = page.getByRole('list', { name: '线程状态' })
  await panel.getByText(budget === 1 ? '文字识别' : '文字识别 1', { exact: true }).waitFor()
  assert.strictEqual(await panel.getByRole('listitem').count(), budget)
  assert.strictEqual(await panel.getByText('初始项目', { exact: true }).count(), budget)
  assert.strictEqual(await panel.getByText('后台续跑.mp4', { exact: false }).count(), 0)
  /** 等待浏览器完成真正的线程创建或退出。 */
  async function checkCount(count: number) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { targetInfos } = await cdp.send('Target.getTargets')
      if (targetInfos.filter((target) => target.type === 'worker').length === count) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('实际 Worker 数未达到 ' + count)
  }
  await checkCount(budget)
  const control = page.getByRole('slider')
  if (budget === 4) {
    // 在三个 OCR 线程均有在途帧时缩容，逐个释放后对同一视频重新扩容。
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLElement>('[aria-label="线程状态"]')?.innerText.match(/运行中/g)?.length ===
        4,
    )
    await control.press('Home')
    await panel.getByText('完成后退出', { exact: true }).first().waitFor()
    await checkCount(2)
    await control.press('End')
    await checkCount(4)
    assert.strictEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem('planet:recognition:settings')!).workers),
      4,
    )
  } else {
    assert(await control.isDisabled())
  }
  await page.keyboard.press('Escape')
  const expected = Array.from({ length: frameCount }, (_, i) => i)
  if (budget === 2) {
    // 以另一项目的详情作为重新进入的首个路由，恢复队列必须能独立发现原项目的任务。
    await page.getByRole('button', { name: '我的项目' }).click()
    await page.getByRole('button', { name: '新建项目' }).click()
    await page.waitForURL((url) => url.hash.startsWith('#/projects/') && url.href !== firstProject)
    const secondProject = page.url()
    const before = await waitForCheckpoint(page, (result) => result.indices.length >= 2)
    assert(before.indices.length < frameCount)
    await page.close()
    page = await context.newPage()
    await page.goto(secondProject)
    await page.getByRole('button', { name: '查看后台任务' }).waitFor({ timeout: 75_000 })
  }
  const after = await waitForCheckpoint(page, (result) => result.asset?.status === 'finished')
  assert.strictEqual(after.asset?.frameCount, frameCount)
  assert.deepEqual(after.indices, expected)
  await page.getByRole('button', { name: '查看后台任务' }).waitFor({ state: 'detached' })
  if (budget !== 2)
    assert.deepEqual(await page.evaluate(() => window.receivedFrames.sort((a, b) => a - b)), expected)
  console.log('已验证实际 Worker 配额 %d，素材完成 %d/%d 帧。', budget, after.indices.length, frameCount)
})
