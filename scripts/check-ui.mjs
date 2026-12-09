/** 对生产构建执行三帧录屏的识别、编辑、备份与原片重新关联验收。 */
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
  await button('选择视频').waitFor({ timeout: 65000 })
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
  await button('选择视频').waitFor({ timeout: 65000 })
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
  await button('识别设置').click()
  await page.getByRole('spinbutton', { name: '并行 Worker 数' }).fill('1')
  await button('应用设置').click()
  await page.getByLabel('选择录屏文件').setInputFiles(clip)
  await button('开始识别').click()
  await page.waitForFunction(() => typeof window.releaseRecognition === 'function', null, { timeout: 90000 })
  await page.getByLabel('实时识别画面').waitFor()
  assert(await page.getByText(/第 \d+ 帧 · 视频/).count())
  await page.getByRole('textbox', { name: '搜索图鉴名称' }).fill('蒸海鲜')
  await page.getByRole('button', { name: /蒸海鲜/ }).click()
  const liveDialog = page.getByRole('dialog', { name: /识别详情/ })
  const activeLit = liveDialog.getByRole('checkbox', { name: '最终点亮' })
  assert(await activeLit.isChecked())
  await activeLit.uncheck()
  await liveDialog.getByRole('button', { name: '应用修改' }).click()
  await button('暂停识别').click()
  await page.evaluate(() => window.releaseRecognition())
  await button('继续识别').waitFor()
  await button('继续识别').click()
  await button('保存修改').waitFor({ timeout: 120000 })
  await page.getByText('有未保存的修改', { exact: true }).waitFor()
  await button('保存修改').click()
  await page.getByText('已保存至历史记录', { exact: true }).waitFor()
  const originalUrl = page.url()
  assert.match(originalUrl, /\/recognition\/.+/)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  // 使用游戏中已知的彩色和灰色条目检验真实导出。
  const exportEvent = page.waitForEvent('download')
  await button('导出点亮图鉴').click()
  const exported = await exportEvent
  const items = JSON.parse(await readFile(await exported.path(), 'utf8')).items
  assert(!items.some(item => item.id === 2010028))
  assert(!items.some(item => item.id === 2010031))

  assert.equal(await page.getByRole('tab', { name: '图鉴分析' }).count(), 0)
  await page.getByRole('textbox', { name: '搜索图鉴名称' }).fill('鲜风龙虾锅')
  await page.getByRole('button', { name: /鲜风龙虾锅/ }).click()
  await page.getByRole('dialog').waitFor()
  await page.waitForFunction(() => {
    const canvas = document.querySelector('canvas')
    return canvas?.width === 1152 && canvas.height === 648
  })
  // 对话框里的筛选必须能被键盘及读屏访问，并可按 ID 重新关联同一图鉴。
  const dialog = page.getByRole('dialog', { name: /识别详情/ })
  await dialog.getByRole('button', { name: /大分类/ }).click()
  await page.getByRole('option', { name: '全部分类', exact: true }).click()
  await page.getByRole('listbox', { name: '大分类' }).waitFor({ state: 'detached' })
  const association = dialog.getByRole('combobox', { name: '对应图鉴' })
  await association.click()
  await association.fill('2010031')
  await page.getByRole('option', { name: /鲜风龙虾锅/ }).waitFor()
  await association.press('ArrowDown')
  await association.press('Enter')
  assert.match(await association.inputValue(), /鲜风龙虾锅/)
  await dialog.getByRole('checkbox', { name: '最终点亮' }).check()
  assert(await dialog.getByRole('checkbox', { name: '最终点亮' }).isChecked())
  await button('应用修改').click()
  await button('识别历史').click()
  await page.getByRole('dialog', { name: '保存修改后离开？' }).waitFor()
  await button('保存并离开').click()
  await page.getByRole('heading', { name: '识别历史' }).waitFor()
  await page.getByRole('button', { name: /planet-ui-three\.mp4/ }).first().click()
  await page.getByText('已保存至历史记录', { exact: true }).waitFor()
  assert.equal(page.url(), originalUrl)

  // 备份恢复到新的历史 ID，再将同一原视频关联回来。
  await page.setViewportSize({ width: 1280, height: 900 })
  const backupEvent = page.waitForEvent('download')
  await button('导出完整备份').click()
  const backup = await backupEvent
  const bytes = await readFile(await backup.path())
  const { task } = JSON.parse(bytes)
  assert.equal(task.frames.length, 3)
  assert.equal(task.edits['id:2010031'].lit, true)
  assert.equal(task.edits['id:2010028'].lit, false)
  await page.getByLabel('选择备份文件').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: bytes })
  await button('关联原视频').waitFor()
  assert.notEqual(page.url(), originalUrl)
  await page.getByLabel('选择要关联的原视频').setInputFiles(clip)
  await button('关联原视频').waitFor({ state: 'detached' })
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await button('导出点亮图鉴').waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '结果页面横向溢出，宽度 ' + width)
  }

  // 可选的整段历史样本验证大列表、默认最高分证据与原有点亮数据。
  if (process.env.FULL_BACKUP_PATH) {
    const archive = JSON.parse(await readFile(process.env.FULL_BACKUP_PATH, 'utf8'))
    await page.getByLabel('选择备份文件').setInputFiles(process.env.FULL_BACKUP_PATH)
    await button('关联原视频').waitFor()
    const list = page.getByRole('list', { name: '识别结果列表' })
    const mounted = await list.getByRole('listitem').count()
    assert(mounted > 0 && mounted < 50)
    assert(await list.evaluate(el => {
      for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
        if (/scroll|auto/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1) return false
      }
      window.scrollTo(0, document.documentElement.scrollHeight / 2)
      return window.scrollY > 0
    }))
    const search = page.getByRole('textbox', { name: '搜索图鉴名称' })
    await search.fill('鲜风龙虾锅')
    await page.getByRole('button', { name: /鲜风龙虾锅/ }).click()
    const strongest = Math.max(...archive.task.frames.flatMap(frame => frame.lines.filter(line => line.match !== 'ignored'
      && line.candidateIds.length === 1 && line.candidateIds[0] === 2010031).map(line => line.confidence)))
    assert.equal(await page.getByRole('dialog').locator('dt', { hasText: '文字置信度' }).evaluate(node => node.nextElementSibling.textContent),
      (strongest * 100).toFixed(1) + '%')
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
    const download = page.waitForEvent('download')
    await button('导出点亮图鉴').click()
    const fullLit = JSON.parse(await readFile(await (await download).path(), 'utf8')).items
    const counts = {}
    for (const item of fullLit) counts[item.category] = (counts[item.category] ?? 0) + 1
    assert.deepEqual(counts, { '植物': 31, '杂物': 13, '生物': 93, '菜肴': 34 })
    console.log('1838 帧历史备份通过页面虚拟滚动、证据首选和四类导出回归。')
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
  await updated.goto(server.resolvedUrls.local[0] + 'history')
  await updated.getByRole('button', { name: '重新加载' }).click()
  await updated.getByRole('heading', { name: '识别历史' }).waitFor({ timeout: 65000 })
  assert.equal(new URL(updated.url()).pathname, '/history')
  await updated.close()
  // 对正式构建的初始化和历史 Worker 丢弃响应，并将测试页的等待期限压缩。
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
  await stalled.goto(server.resolvedUrls.local[0] + 'history')
  await stalled.getByText(/模型准备长时间没有响应/).waitFor()
  await stalled.evaluate(() => { window.retryInit = true })
  await stalled.getByRole('button', { name: '重新检查' }).click()
  await stalled.getByText(/本地数据线程长时间没有响应/).waitFor({ timeout: 65000 })
  await stalled.evaluate(() => { window.restoreData = true })
  await stalled.getByRole('button', { name: '重试', exact: true }).click()
  await stalled.getByText('暂无识别任务').waitFor()
  await stalled.close()
  console.log('正式构建通过录屏识别与校对、历史与备份往返、原片关联、响应式布局、浏览器更换提示和版本更新验收。')
} catch (error) {
  console.error(await page.locator('body').innerText().catch(() => ''))
  throw error
} finally {
  await browser.close()
  await new Promise(resolve => server.httpServer.close(resolve))
  await rm(folder, { recursive: true, force: true })
}
