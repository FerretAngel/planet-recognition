/** 对正式构建执行跨视频与截图的项目识别、人工覆盖、备份恢复及主题验收。 */

import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { assert } from 'vitest'
import { previewSite, test } from '../browser-fixtures.ts'
import { recordingPath } from '../recording.ts'

/** 该验收页面用于释放模拟故障的控制标志。 */
declare const window: Window &
  Pick<typeof globalThis, 'Worker'> & { releaseRecognition(): void; retryInit: boolean; restoreData: boolean }

/** 检查各页面共享的图标链接及其水平位置。
 * @param {Page} page 当前打开的启动页或项目页面。
 * @returns {Promise<void>} 链接、图标和居中位置均已验证。
 */
async function checkSourceLink(page: Page) {
  const footer = page.getByRole('contentinfo')
  const link = footer.getByRole('link', { name: 'GitHub', exact: true })
  assert.equal(await link.getAttribute('href'), 'https://github.com/FerretAngel/planet-recognition')
  assert(await link.locator('svg').isVisible())
  const area = await footer.boundingBox()
  const bounds = await link.boundingBox()
  assert(area && bounds)
  assert(Math.abs(bounds.x + bounds.width / 2 - (area.x + area.width / 2)) <= 1)
}

test('从项目界面识别、校对、备份并恢复多份素材', async ({ browser, folder }) => {
  const clip = join(folder, 'planet-ui-three.mp4')
  // 从本地基准录屏生成含 B 帧的短菜肴片段，同时检查末帧定位。
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v',
    'error',
    '-ss',
    '62.33',
    '-i',
    recordingPath,
    '-an',
    '-frames:v',
    '3',
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '14',
    '-movflags',
    '+faststart',
    clip,
  ])
  const shot = join(folder, '同一菜肴截图.png')
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v',
    'error',
    '-i',
    clip,
    '-frames:v',
    '1',
    '-threads',
    '1',
    shot,
  ])
  const server = await previewSite(process.env.SITE_BASE)
  const page = await browser.newPage({
    colorScheme: 'light',
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN',
    acceptDownloads: true,
  })
  page.setDefaultTimeout(25000)
  page.on('pageerror', (error) => console.error(error.message))
  /** 按用户可见名称定位唯一按钮。
   * @param {string} name 按钮文本。
   * @returns {import('playwright-core').Locator} 可执行真实交互的按钮。
   */
  function button(name: string) {
    return page.getByRole('button', { name, exact: true })
  }
  try {
    // 限制整个页面使用两个 Worker，留住第二帧真实的项目增量，验证人工编辑与迟到结果的顺序。
    await page.addInitScript(() => {
      localStorage.setItem(
        'planet:recognition:settings',
        JSON.stringify({ high: 0.65, low: 0.5, workers: 2 }),
      )
      const NativeWorker = window.Worker
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          this.addEventListener('message', (event) => {
            const update = event.data
            if (
              update?.type !== 'project' ||
              update.event.type !== 'frame' ||
              update.event.frame.index !== 1 ||
              !event.isTrusted
            )
              return
            event.stopImmediatePropagation()
            window.releaseRecognition = () =>
              this.dispatchEvent(new MessageEvent('message', { data: event.data }))
          })
        }
      }
    })
    await page.goto(server.resolvedUrls!.local[0])
    await page.getByRole('heading', { name: '初始项目', exact: true }).waitFor({ timeout: 65000 })
    await checkSourceLink(page)
    await button('我的项目').click()
    await button('新建项目').waitFor()
    await checkSourceLink(page)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const theme = page.getByRole('button', { name: /外观模式，当前/ })
    const shell = page.locator('.theme-switch')
    await theme.locator('svg.lucide-sun').waitFor()
    const collapsed = await shell.boundingBox()
    assert.isNotNull(collapsed)
    assert.strictEqual(collapsed.width, collapsed.height)
    await theme.hover()
    const options = shell.getByRole('tablist', { name: '外观模式' })
    await options.waitFor()
    await page.waitForFunction(() => {
      const container = document.querySelector('.theme-switch')
      return (
        container &&
        container.clientWidth >= (container.querySelector('[role="tablist"]')?.clientWidth ?? Infinity)
      )
    })
    const expanded = await shell.boundingBox()
    assert.isNotNull(expanded)
    assert.strictEqual(expanded.x + expanded.width, collapsed.x + collapsed.width)
    assert.strictEqual(expanded.height, collapsed.height)
    assert(expanded.width > 3 * collapsed.width)
    assert.strictEqual(await options.getByRole('tab').count(), 3)
    assert.strictEqual(await theme.count(), 0)
    await page.getByRole('tab', { name: '深色', exact: true }).click()
    assert(await page.locator('html.dark').count())
    await page.keyboard.press('Escape')
    await page.mouse.move(0, 0)
    await page.reload()
    await button('新建项目').waitFor({ timeout: 65000 })
    assert(await page.locator('html.dark[data-theme-mode="dark"]').count())
    await page.keyboard.press('Tab')
    await theme.focus()
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'tab')
    assert.strictEqual(await page.evaluate(() => document.activeElement?.textContent), '深色')
    await page.getByRole('tab', { name: '浅色', exact: true }).click()
    assert(await page.locator('html.light').count())
    await page.getByRole('tab', { name: '自动', exact: true }).click()
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.locator('html.dark[data-theme-mode="auto"]').waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('tablist', { name: '外观模式' }).waitFor({ state: 'hidden' })
    await theme.locator('svg.lucide-moon').waitFor()
    await page.emulateMedia({ colorScheme: 'light' })
    await theme.locator('svg.lucide-sun').waitFor()
    assert.strictEqual(await theme.getAttribute('aria-label'), '外观模式，当前浅色，跟随系统')
    await theme.hover()
    assert.strictEqual(await options.getByRole('tab', { name: '自动' }).getAttribute('aria-selected'), 'true')
    await button('新建项目').click()
    await button('编辑项目资料').waitFor()
    const originalUrl = page.url()
    assert.strictEqual(new URL(originalUrl).pathname, new URL(server.resolvedUrls!.local[0]).pathname)
    assert.match(new URL(originalUrl).hash, /^#\/projects\/[^/]+$/)
    await page.goBack()
    await button('新建项目').waitFor()
    await page.goForward()
    await button('编辑项目资料').waitFor()
    assert.strictEqual(page.url(), originalUrl)
    const articles = page.locator('article[data-item-id]')
    const categories = page.getByRole('tablist', { name: '图鉴大分类' })
    await page.getByRole('heading', { name: /图鉴结果.*2283 项/ }).waitFor()
    assert.strictEqual(
      await categories.getByRole('tab', { name: '全部', exact: true }).getAttribute('aria-selected'),
      'true',
    )
    await articles.first().waitFor({ state: 'attached' })
    assert((await articles.count()) < 2283)
    const rename = page.getByRole('dialog')
    await button('编辑项目资料').click()
    await rename.getByRole('textbox', { name: '名称' }).fill('海岛收集')
    await rename.getByRole('button', { name: '保存' }).click()
    await page.getByRole('heading', { name: '海岛收集', exact: true }).waitFor()

    const tab = (name: string) => page.getByRole('tab', { name, exact: true })
    const card = (id: number) => page.locator('article[data-item-id="' + id + '"]')
    const search = page.getByLabel('搜索图鉴名称')
    // 小类选择与搜索、状态分别生效，空结果也可直接切换小类。
    await categories.getByRole('tab', { name: '生物', exact: true }).click()
    const subtabs = page.getByRole('tablist', { name: '图鉴小分类' })
    const allSubs = subtabs.getByRole('tab', { name: '全部', exact: true })
    assert.strictEqual(await allSubs.getAttribute('aria-selected'), 'true')
    await subtabs.getByRole('tab', { name: '昆虫' }).click()
    await page.waitForFunction(
      () =>
        document.querySelectorAll('[data-subcategory]').length === 1 &&
        document.querySelector('[data-subcategory="昆虫"]'),
    )
    await search.fill('独角仙')
    await page.waitForFunction(() => document.querySelectorAll('article[data-item-id]').length === 1)
    await tab('已识别').click()
    await page.getByText('没有符合条件的图鉴').waitFor()
    assert.strictEqual(await subtabs.getByRole('tab', { name: '昆虫' }).getAttribute('aria-selected'), 'true')
    await search.fill('')
    await tab('家具').click()
    assert.strictEqual(await allSubs.getAttribute('aria-selected'), 'true')
    await search.fill('1101')
    await card(1101).getByRole('button', { name: '收集', exact: true }).click()
    await card(1101).getByRole('button', { name: '取消收集' }).waitFor()
    assert.strictEqual(await card(1101).getByRole('button', { name: '结果' }).count(), 0)
    await tab('已收集').click()
    assert.strictEqual(await articles.count(), 1)
    await search.fill('')
    await tab('菜肴').click()
    await search.fill('2010028')

    const input = page.getByLabel('选择视频或截图')
    // 两种不同素材加入同一队列，第一张截图应先产生真实彩色证据。
    await input.setInputFiles([shot, clip])
    await page.getByRole('button', { name: '全部开始' }).click()
    await page.waitForFunction(() => typeof window.releaseRecognition === 'function', null, {
      timeout: 150000,
    })
    await card(2010028).getByRole('button', { name: '取消收集' }).click()
    await card(2010028).getByRole('button', { name: '收集', exact: true }).waitFor()
    await page.evaluate(() => window.releaseRecognition())

    /** 从正式界面取得已写入本地的 JSON 下载。
     * @param {string} name 用户操作按钮。
     * @returns {Promise<Buffer>} JSON 文件字节。
     */
    async function download(name: string) {
      const event = page.waitForEvent('download')
      await button(name).click()
      return readFile(await (await event).path())
    }
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[aria-label="项目素材"] li')].every((li) =>
        li.textContent.includes('已完成'),
      ),
    )
    const backup = JSON.parse((await download('导出数据')).toString('utf8'))
    assert.strictEqual(backup.version, 4)
    assert(backup.collected.furniture.includes('1101') && !backup.collected.cooking?.includes('2110028'))
    await card(2010028).getByRole('button', { name: '结果' }).click()
    const evidence = page.getByRole('dialog')
    const nextResult = evidence.getByRole('button', { name: '下一张结果' })
    const previousResult = evidence.getByRole('button', { name: '上一张结果' })
    assert(await previousResult.isDisabled())
    const sourceNames = new Set()
    const persistentCanvas = await evidence.locator('canvas').elementHandle()
    for (;;) {
      await evidence.locator('figure[aria-busy="false"]').waitFor()
      assert(await persistentCanvas.evaluate((node) => node.isConnected))
      await evidence.locator('canvas').waitFor()
      assert.strictEqual(await evidence.locator('figure').count(), 1)
      sourceNames.add(await evidence.locator('figcaption strong').innerText())
      if (await nextResult.isDisabled()) break
      await nextResult.click()
    }
    assert.deepEqual([...sourceNames].sort(), ['planet-ui-three.mp4', '同一菜肴截图.png'])
    assert.strictEqual(await evidence.getByRole('checkbox').count(), 0)
    await page.keyboard.press('Escape')

    await page.reload()
    await page.getByRole('heading', { name: '海岛收集' }).waitFor({ timeout: 65000 })
    await tab('菜肴').click()
    await search.fill('2010028')
    await card(2010028).getByRole('button', { name: '收集', exact: true }).waitFor()
    const journalFile = {
      name: '手账.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          ...backup,
          collected: { ...backup.collected, cooking: ['2110028'] },
        }),
      ),
    }
    const upload = page.getByLabel('选择 Wiki 手账文件')
    await upload.setInputFiles(journalFile)
    const confirm = page.getByRole('dialog')
    await confirm.getByText(/新增 1 项/).waitFor()
    await confirm.getByText('取消', { exact: true }).click()
    await card(2010028).getByRole('button', { name: '收集', exact: true }).waitFor()
    await upload.setInputFiles(journalFile)
    await confirm.getByRole('button', { name: '确认导入' }).click()
    await card(2010028).getByRole('button', { name: '取消收集' }).waitFor()
    await card(2010028).getByRole('button', { name: '结果' }).waitFor()
    assert.strictEqual(page.url(), originalUrl)
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 })
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        '项目页横向溢出：' + width,
      )
    }

    // 独立页面模拟浏览器缺少逐帧解码能力及资源版本更新，检查用户能看到的处理方式。
    const unavailable = await browser.newPage()
    await unavailable.addInitScript(() => {
      Object.defineProperty(window, 'VideoDecoder', { value: undefined })
    })
    await unavailable.goto(server.resolvedUrls!.local[0])
    const reason = await unavailable.getByRole('alert').innerText()
    assert.match(reason, /逐帧视频解码/)
    assert.match(reason, /Chromium 或 Safari/)
    await unavailable.close()
    const touch = await browser.newPage({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 320, height: 640 },
    })
    await touch.addInitScript(() => {
      Object.defineProperty(window, 'VideoDecoder', { value: undefined })
    })
    await touch.goto(server.resolvedUrls!.local[0])
    await touch.getByRole('button', { name: /外观模式/ }).tap()
    await touch.getByRole('tab', { name: '深色', exact: true }).tap()
    await touch.getByRole('heading', { name: '当前环境缺少识别能力' }).tap()
    assert.strictEqual(await touch.getByRole('tablist', { name: '外观模式' }).count(), 0)
    assert(await touch.locator('html.dark').count())
    await checkSourceLink(touch)
    await touch.close()
    const plain = await browser.newPage({ javaScriptEnabled: false })
    await plain.route('**/*.css', (route) => route.abort())
    await plain.goto(server.resolvedUrls!.local[0])
    assert(await plain.getByText(/请在浏览器设置中启用 JavaScript/).isVisible())
    assert(await plain.getByRole('link', { name: '重新加载' }).isVisible())
    await checkSourceLink(plain)
    await plain.close()
    const updated = await browser.newPage()
    await updated.route(
      '**/version.json',
      (route) =>
        route.fulfill({
          json: {
            build: 'new-release',
            version: '9.0.0',
            releases: [{ version: '9.0.0', date: '', changes: ['测试更新'] }],
          },
        }),
      {
        times: 1,
      },
    )
    await updated.goto(server.resolvedUrls!.local[0] + '#/projects')
    await updated.getByText('测试更新').waitFor()
    await updated.getByRole('button', { name: '稍后' }).click()
    await updated.getByRole('heading', { name: '我的项目' }).waitFor({ timeout: 65000 })
    assert.strictEqual(updated.url(), server.resolvedUrls!.local[0] + '#/projects')
    await updated.close()
    // 丢弃指定请求编号的响应并触发该请求自己的超时。其他数据操作使用真实时钟与 Worker。
    const stalled = await browser.newPage()
    await stalled.addInitScript(() => {
      const NativeWorker = window.Worker
      const schedule = window.setTimeout.bind(window)
      const latest = new Map<number, { timer: number; fn: TimerHandler; args: unknown[] }>()
      window.setTimeout = (fn, ms, ...args) => {
        const timer = schedule(fn, ms, ...args)
        if (ms === 120000 || ms === 300000) latest.set(ms, { timer, fn, args })
        return timer
      }
      window.Worker = class extends NativeWorker {
        blocked = new Set<number>()
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          this.addEventListener('message', (event) => {
            if (this.blocked.has(event.data?.id)) event.stopImmediatePropagation()
          })
        }
        postMessage(
          message: import('../../src/tasks/background-types').Request & { id: number },
          transfer: Transferable[] | StructuredSerializeOptions = [],
        ) {
          const init = message.type === 'initialize' && !window.retryInit
          const data =
            message.type === 'data' && ['list', 'usage'].includes(message.action.op) && !window.restoreData
          if (init || data) {
            this.blocked.add(message.id)
            const { timer, fn, args } = latest.get(init ? 120000 : 300000)!
            clearTimeout(timer)
            schedule(fn, 150, ...args)
          }
          super.postMessage(message, Array.isArray(transfer) ? { transfer } : transfer)
        }
      }
    })
    await stalled.goto(server.resolvedUrls!.local[0] + '#/projects')
    await stalled.getByRole('heading', { name: '初始化未完成' }).waitFor()
    await stalled
      .getByRole('alert')
      .getByText(/后台任务长时间没有响应/)
      .waitFor()
    await stalled.evaluate(() => {
      window.retryInit = true
    })
    await stalled.getByRole('button', { name: '重新检查' }).click()
    await stalled.getByRole('heading', { name: '我的项目' }).waitFor({ timeout: 65000 })
    await stalled
      .getByRole('alert')
      .getByText(/后台任务长时间没有响应/)
      .first()
      .waitFor()
    await stalled.evaluate(() => {
      window.restoreData = true
    })
    await stalled.getByRole('button', { name: '重试', exact: true }).click()
    await stalled.getByText('暂无项目').waitFor()
    await stalled.close()
    console.log(
      '通过按大分类展示图鉴、项目改名与即时收集、截图及三帧视频 OCR、跨来源保留人工决定、原帧查看、项目备份、响应式布局与兼容提示验收。',
    )
  } catch (error) {
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(0, 2200),
    )
    throw error
  }
})
