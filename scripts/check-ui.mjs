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
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', acceptDownloads: true })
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
  await page.goto(server.resolvedUrls.local[0])
  await button('选择视频').waitFor({ timeout: 65000 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await button('识别设置').click()
  await page.getByRole('spinbutton', { name: '并行 Worker 数' }).fill('1')
  await button('应用设置').click()
  await page.getByLabel('选择录屏文件').setInputFiles(clip)
  await button('开始识别').click()
  await page.getByText('已保存至历史记录', { exact: true }).waitFor({ timeout: 120000 })
  const originalUrl = page.url()
  assert.match(originalUrl, /\/recognition\/.+/)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  // 使用游戏中已知的彩色和灰色条目检验真实导出。
  const exportEvent = page.waitForEvent('download')
  await button('导出点亮图鉴').click()
  const exported = await exportEvent
  const items = JSON.parse(await readFile(await exported.path(), 'utf8')).items
  assert(items.some(item => item.id === 2010028))
  assert(!items.some(item => item.id === 2010031))

  await page.getByRole('tab', { name: '图鉴分析' }).click()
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

  // 独立页面模拟浏览器缺少逐帧解码能力及资源版本更新，检查用户能看到的处理方式。
  const unavailable = await browser.newPage()
  await unavailable.addInitScript(() => { Object.defineProperty(window, 'VideoDecoder', { value: undefined }) })
  await unavailable.goto(server.resolvedUrls.local[0])
  const reason = await unavailable.getByRole('alert').innerText()
  assert.match(reason, /逐帧视频解码/)
  assert.match(reason, /Chromium 或 Safari/)
  await unavailable.close()
  const updated = await browser.newPage()
  await updated.route('**/version.json', route => route.fulfill({ json: { build: 'new-release' } }), { times: 1 })
  await updated.goto(server.resolvedUrls.local[0] + 'history')
  await updated.getByRole('button', { name: '重新加载' }).click()
  await updated.getByRole('heading', { name: '识别历史' }).waitFor({ timeout: 65000 })
  assert.equal(new URL(updated.url()).pathname, '/history')
  await updated.close()
  console.log('正式构建通过录屏识别与校对、历史与备份往返、原片关联、响应式布局、浏览器更换提示和版本更新验收。')
} catch (error) {
  console.error(await page.locator('body').innerText().catch(() => ''))
  throw error
} finally {
  await browser.close()
  await new Promise(resolve => server.httpServer.close(resolve))
  await rm(folder, { recursive: true, force: true })
}
