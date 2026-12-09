/** 对正式构建执行跨视频与截图的项目识别、人工覆盖、备份恢复及主题验收。 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const folder = await mkdtemp(join(tmpdir(), 'planet-ui-'))
const clip = join(folder, 'planet-ui-three.mp4')
// 从随仓库提供的录屏生成含 B 帧的短菜肴片段，同时检查末帧定位。
execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-ss', '62.33', '-i',
  'input/PixPin_2026-12-08_16-49-03.mp4', '-an', '-frames:v', '3', '-c:v', 'libx264',
  '-preset', 'fast', '-crf', '14', '-movflags', '+faststart', clip])
const shot = join(folder, '同一菜肴截图.png')
execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-i', clip, '-frames:v', '1', '-threads', '1', shot])
const server = await preview({ preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--disable-gpu'] })
const page = await browser.newPage({ colorScheme: 'light', viewport: { width: 390, height: 844 }, locale: 'zh-CN', acceptDownloads: true })
page.setDefaultTimeout(25000)
page.on('pageerror', error => console.error(error.message))
/** 按用户可见名称定位唯一按钮。
 * @param {string} name 按钮文本。
 * @returns {import('playwright-core').Locator} 可执行真实交互的按钮。
 */
function button(name) {
  return page.getByRole('button', { name, exact: true })
}

try {
  // 留住第二个真实 OCR 回包，稳定复现用户编辑期间后台继续识别的时序。
  await page.addInitScript(() => {
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options)
        if (!String(url).includes('recognition.worker')) return
        this.addEventListener('message', event => {
          if (event.data?.type !== 'result' || event.data.frame.index !== 1 || !event.isTrusted) return
          event.stopImmediatePropagation()
          window.releaseRecognition = () => this.dispatchEvent(new MessageEvent('message', { data: event.data }))
        })
      }
    }
  })
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('heading', { name: '初始项目', exact: true }).waitFor({ timeout: 65000 })
  await button('我的项目').click()
  await button('新建项目').waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const theme = page.getByRole('button', { name: /外观模式，当前/ })
  const shell = page.locator('.theme-switch')
  await theme.locator('svg.lucide-sun').waitFor()
  const collapsed = await shell.boundingBox()
  assert.equal(collapsed.width, collapsed.height)
  await theme.hover()
  const options = shell.getByRole('tablist', { name: '外观模式' })
  await options.waitFor()
  await page.waitForFunction(() => {
    const container = document.querySelector('.theme-switch')
    return container.clientWidth >= container.querySelector('[role="tablist"]').clientWidth
  })
  const expanded = await shell.boundingBox()
  assert.equal(expanded.x + expanded.width, collapsed.x + collapsed.width)
  assert.equal(expanded.height, collapsed.height)
  assert(expanded.width > 3 * collapsed.width)
  assert.equal(await options.getByRole('tab').count(), 3)
  assert.equal(await theme.count(), 0)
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
  assert.equal(await page.evaluate(() => document.activeElement.textContent), '深色')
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
  assert.equal(await theme.getAttribute('aria-label'), '外观模式，当前浅色，跟随系统')
  await theme.hover()
  assert.equal(await options.getByRole('tab', { name: '自动' }).getAttribute('aria-selected'), 'true')
  // 只对本浏览器限制并行度，运行实际的单帧推理和三帧视频任务。
  await page.evaluate(() => localStorage.setItem('planet:recognition:settings', JSON.stringify({ high: .65, low: .5, workers: 1 })))
  await button('新建项目').click()
  await button('重命名项目').waitFor()
  const originalUrl = page.url()
  assert.match(originalUrl, /\/projects\/[^/]+$/)
  const articles = page.locator('article[data-item-id]')
  await page.waitForFunction(() => document.querySelectorAll('article[data-item-id]').length === 269)
  const rename = page.getByRole('dialog')
  await button('重命名项目').click()
  await rename.getByRole('textbox').fill('海岛收集')
  await rename.getByRole('button', { name: '确定' }).click()
  await page.getByRole('heading', { name: '海岛收集', exact: true }).waitFor()

  const tab = name => page.getByRole('tab', { name, exact: true })
  const card = id => page.locator('article[data-item-id="' + id + '"]')
  const search = page.getByLabel('搜索图鉴名称')
  // 小类选择与搜索、状态分别生效，空结果也可直接切换小类。
  const subtabs = page.getByRole('tablist', { name: '图鉴小分类' })
  const allSubs = subtabs.getByRole('tab', { name: '全部', exact: true })
  assert.equal(await allSubs.getAttribute('aria-selected'), 'true')
  await subtabs.getByRole('tab', { name: '昆虫' }).click()
  await page.waitForFunction(() => document.querySelectorAll('[data-subcategory]').length === 1 && document.querySelector('[data-subcategory="昆虫"]'))
  await search.fill('独角仙')
  await page.waitForFunction(() => document.querySelectorAll('article[data-item-id]').length === 1)
  await tab('已识别').click()
  await page.getByText('没有符合条件的图鉴').waitFor()
  assert.equal(await subtabs.getByRole('tab', { name: '昆虫' }).getAttribute('aria-selected'), 'true')
  await search.fill('')
  await tab('家具').click()
  assert.equal(await allSubs.getAttribute('aria-selected'), 'true')
  await search.fill('1101')
  await card(1101).getByRole('button', { name: '收集', exact: true }).click()
  await card(1101).getByRole('button', { name: '取消收集' }).waitFor()
  assert.equal(await card(1101).getByRole('button', { name: '结果' }).count(), 0)
  await tab('已收集').click()
  assert.equal(await articles.count(), 1)
  await search.fill('')
  await tab('菜肴').click()
  await search.fill('2010028')

  const input = page.getByLabel('选择视频或截图')
  // 两种不同素材加入同一队列，第一张截图应先产生真实彩色证据。
  await input.setInputFiles([shot, clip])
  await page.waitForFunction(() => document.querySelector('[aria-label="实时识别画面"]') ||
    Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes('开始队列') && !b.disabled))
  const start = page.getByRole('button', { name: /开始队列/ })
  if (await start.isVisible()) await start.click()
  await page.waitForFunction(() => typeof window.releaseRecognition === 'function', null, { timeout: 150000 })
  await card(2010028).getByRole('button', { name: '取消收集' }).click()
  await card(2010028).getByRole('button', { name: '收集', exact: true }).waitFor()
  await page.evaluate(() => window.releaseRecognition())
  await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes('导出项目备份') && !b.disabled))

  /** 从正式界面取得已写入本地的 JSON 下载。
   * @param {string} name 用户操作按钮。
   * @returns {Promise<Buffer>} JSON 文件字节。
   */
  async function download(name) {
    const event = page.waitForEvent('download')
    await button(name).click()
    return readFile(await (await event).path())
  }
  let backup
  for (let n = 0; n < 30; n++) {
    backup = JSON.parse(await download('导出项目备份'))
    if (backup.assets.length === 2 && backup.assets.every(a => a.status === 'finished')) break
    await page.waitForTimeout(450)
  }
  assert.equal(backup.project.name, '海岛收集')
  assert.equal(backup.project.overrides['2010028'], false)
  assert.equal(backup.project.overrides['1101'], true)
  assert.equal(backup.catalog.items.length, 2283)
  assert.deepEqual(backup.assets.map(a => [a.kind, a.frames.length, a.status]).sort(), [['image', 1, 'finished'], ['video', 3, 'finished']])
  assert(backup.assets.every(a => a.frames.every(f => f.lines.some(l => l.candidateIds.includes(2010028)))))
  const lit = JSON.parse(await download('导出收集清单')).items
  assert(lit.some(i => i.id === 1101) && !lit.some(i => i.id === 2010028))
  await card(2010028).getByRole('button', { name: '结果' }).click()
  const evidence = page.getByRole('dialog')
  const nextResult = evidence.getByRole('button', { name: '下一张结果' })
  const previousResult = evidence.getByRole('button', { name: '上一张结果' })
  assert(await previousResult.isDisabled())
  const sourceNames = new Set()
  const persistentCanvas = await evidence.locator('canvas').elementHandle()
  do {
    await evidence.locator('figure[aria-busy="false"]').waitFor()
    assert(await persistentCanvas.evaluate(node => node.isConnected))
    await evidence.locator('canvas').waitFor()
    assert.equal(await evidence.locator('figure').count(), 1)
    sourceNames.add(await evidence.locator('figcaption strong').innerText())
    if (await nextResult.isDisabled()) break
    await nextResult.click()
  } while (true)
  assert.deepEqual([...sourceNames].sort(), ['planet-ui-three.mp4', '同一菜肴截图.png'])
  assert.equal(await evidence.getByRole('checkbox').count(), 0)
  await page.keyboard.press('Escape')

  await page.reload()
  await page.getByRole('heading', { name: '海岛收集' }).waitFor({ timeout: 65000 })
  await tab('菜肴').click()
  await search.fill('2010028')
  await card(2010028).getByRole('button', { name: '收集', exact: true }).waitFor()
  await page.goto(server.resolvedUrls.local[0] + 'projects')
  await page.getByRole('button', { name: /海岛收集/ }).first().waitFor({ timeout: 65000 })
  await page.getByLabel('选择项目备份').setInputFiles({ name: '项目备份.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) })
  await page.getByRole('heading', { name: '海岛收集', exact: true }).waitFor({ timeout: 65000 })
  assert.notEqual(page.url(), originalUrl)
  await tab('菜肴').click()
  await search.fill('2010028')
  await card(2010028).getByRole('button', { name: '结果' }).waitFor()
  const imageRow = page.getByRole('list', { name: '项目素材' }).getByRole('listitem').filter({ hasText: '同一菜肴截图.png' })
  const chooser = page.waitForEvent('filechooser')
  await imageRow.getByRole('button', { name: '关联原素材' }).click()
  await (await chooser).setFiles(shot)
  await imageRow.getByRole('button', { name: '关联原素材' }).waitFor({ state: 'detached' })
  await card(2010028).getByRole('button', { name: '结果' }).click()
  do {
    await evidence.locator('figure[aria-busy="false"]').waitFor()
    const source = await evidence.locator('figcaption strong').innerText()
    if (source === '同一菜肴截图.png') await evidence.locator('canvas').waitFor()
    else await evidence.getByText('关联原素材后可查看此画面。').waitFor()
    if (await nextResult.isDisabled()) break
    await nextResult.click()
  } while (true)
  await page.keyboard.press('Escape')
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '项目页横向溢出：' + width)
  }

  // 独立页面模拟浏览器缺少逐帧解码能力及资源版本更新，检查用户能看到的处理方式。
  const unavailable = await browser.newPage()
  await unavailable.addInitScript(() => { Object.defineProperty(window, 'VideoDecoder', { value: undefined }) })
  await unavailable.goto(server.resolvedUrls.local[0])
  const reason = await unavailable.getByRole('alert').innerText()
  assert.match(reason, /逐帧视频解码/)
  assert.match(reason, /Chromium 或 Safari/)
  await unavailable.close()
  const touch = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 640 } })
  await touch.addInitScript(() => { Object.defineProperty(window, 'VideoDecoder', { value: undefined }) })
  await touch.goto(server.resolvedUrls.local[0])
  await touch.getByRole('button', { name: /外观模式/ }).tap()
  await touch.getByRole('tab', { name: '深色', exact: true }).tap()
  await touch.getByRole('heading', { name: '当前环境缺少识别能力' }).tap()
  assert.equal(await touch.getByRole('tablist', { name: '外观模式' }).count(), 0)
  assert(await touch.locator('html.dark').count())
  await touch.close()
  const plain = await browser.newPage({ javaScriptEnabled: false })
  await plain.goto(server.resolvedUrls.local[0])
  assert(await plain.getByText(/请在浏览器设置中启用 JavaScript/).isVisible())
  assert(await plain.getByRole('link', { name: '重新加载' }).isVisible())
  await plain.close()
  const updated = await browser.newPage()
  await updated.route('**/version.json', route => route.fulfill({ json: { build: 'new-release' } }), { times: 1 })
  await updated.goto(server.resolvedUrls.local[0] + 'projects')
  await updated.getByRole('button', { name: '重新加载' }).click()
  await updated.getByRole('heading', { name: '我的项目' }).waitFor({ timeout: 65000 })
  assert.equal(new URL(updated.url()).pathname, '/projects')
  await updated.close()
  // 对正式构建的初始化和项目存储 Worker 丢弃响应，并将测试页的等待期限压缩。
  const stalled = await browser.newPage()
  await stalled.addInitScript(() => {
    const original = window.Worker
    const schedule = window.setTimeout
    window.Worker = class extends original {
      constructor(url, options) {
        super(url, options)
        const firstInit = String(url).includes('init.worker') && !window.stalledInit
        const data = String(url).includes('data.worker') && !window.restoreData
        if (firstInit || data) {
          window.stalledInit = true
          this.addEventListener('message', event => event.stopImmediatePropagation())
        }
      }
    }
    window.setTimeout = (fn, ms, ...args) => schedule(fn, (window.stalledInit && !window.retryInit && ms === 120000) ||
      (!window.restoreData && ms === 300000) ? 200 : ms, ...args)
  })
  await stalled.goto(server.resolvedUrls.local[0] + 'projects')
  await stalled.getByText(/模型准备长时间没有响应/).waitFor()
  await stalled.evaluate(() => { window.retryInit = true })
  await stalled.getByRole('button', { name: '重新检查' }).click()
  await stalled.getByText(/本地数据线程长时间没有响应/).waitFor({ timeout: 65000 })
  await stalled.evaluate(() => { window.restoreData = true })
  await stalled.getByRole('button', { name: '重试', exact: true }).click()
  await stalled.getByText('暂无项目').waitFor()
  await stalled.close()
  console.log('通过按大分类展示图鉴、项目改名与即时收集、截图及三帧视频 OCR、跨来源保留人工决定、原帧查看、项目备份、响应式布局与兼容提示验收。')
} catch (error) {
  console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2200))
  throw error
} finally {
  await browser.close()
  await new Promise(resolve => server.httpServer.close(resolve))
  await rm(folder, { recursive: true, force: true })
}
