/** 用两个独立的生产构建验证显式更新、失败恢复、跨版本日志和离线重启。 */
import { execFileSync } from 'node:child_process'
import { cp, readFile, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, resolve } from 'node:path'
import { assert } from 'vitest'
import { test } from '../browser-fixtures.ts'

test('准备完整的新版本后才切换，并在断网时恢复同一个项目', async ({ browser, folder }) => {
  const source = resolve('dist')
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const old = JSON.parse(await readFile(join(source, 'version.json'), 'utf8'))
  const shell = await readFile(join(source, 'index.html'), 'utf8')
  const entry = /src="([^"]*assets\/index-[^"]+\.js)"/.exec(shell)
  assert(entry, '生产构建应包含入口模块')
  const base = new URL(entry[1], 'http://localhost').pathname.split('assets/')[0]
  const major = Number(pkg.version.split('.')[0]) + 1
  const latest = major + '.1.0'
  const middle = major + '.0.0'
  // 在临时目录构建跨两个版本的发布物，共用仓库中已准备的模型。
  await Promise.all(
    ['src', 'index.html', 'vite.config.ts', 'tsconfig.json'].map((path) =>
      cp(path, join(folder, path), { recursive: true }),
    ),
  )
  await Promise.all(
    ['node_modules', 'public'].map((path) => symlink(resolve(path), join(folder, path), 'dir')),
  )
  await writeFile(join(folder, 'package.json'), JSON.stringify({ ...pkg, version: latest }))
  await writeFile(
    join(folder, 'src/pwa/releases.json'),
    JSON.stringify([
      { version: latest, date: '', changes: ['新版验收日志'] },
      { version: middle, date: '', changes: ['中间版本日志'] },
      ...old.releases,
    ]),
  )
  execFileSync(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'build', '--base', base], {
    cwd: folder,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  })

  let root = source
  let corrupt = false
  let versionGate: Promise<void> | undefined
  let finishCheck: (() => void) | undefined
  const requests: string[] = []
  const mime: Record<string, string> = {
    '.js': 'text/javascript',
    '.html': 'text/html',
    '.css': 'text/css',
    '.wasm': 'application/wasm',
    '.webmanifest': 'application/manifest+json',
    '.png': 'image/png',
    '.json': 'application/json',
  }
  const server = createServer(async (req, res) => {
    const path = new URL(req.url || '/', 'http://localhost').pathname.slice(base.length) || 'index.html'
    if (!req.url?.startsWith(base) || path.includes('..')) {
      res.writeHead(404).end()
      return
    }
    requests.push(path)
    try {
      if (path === 'version.json') await versionGate
      const bytes = await readFile(join(root, path))
      res.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream')
      res.setHeader('Cache-Control', 'no-store')
      if (corrupt && path === 'index.html' && req.headers['x-planet-prepare']) {
        await new Promise((resolve) => setTimeout(resolve, 900))
        res.end('incomplete deployment')
      } else res.end(bytes)
    } catch {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, colorScheme: 'dark' })
  const page = await ctx.newPage()
  page.setDefaultTimeout(45000)
  page.on('pageerror', (error) => console.error(error.message))
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  try {
    await page.goto('http://127.0.0.1:' + (server.address() as AddressInfo).port + base)
    await page.getByRole('heading', { name: '初始项目', exact: true }).waitFor()
    const cdp = await ctx.newCDPSession(page)
    const manifest = await cdp.send('Page.getAppManifest')
    assert.deepEqual(manifest.errors, [])
    assert.equal(JSON.parse(manifest.data || '{}').display, 'standalone')
    await cdp.detach()
    const original = page.url()
    await button('我的项目').click()
    await button('关于').click()
    await page.getByText(/离线识别已就绪/).waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    // 在日志顶部检查更新。反馈应直接出现在视口内，包括断网后的重试。
    versionGate = new Promise<void>((resolve) => {
      finishCheck = resolve
    })
    for (const offline of [false, true, false]) {
      await ctx.setOffline(offline)
      await button('检查更新').click()
      if (versionGate) {
        const pending = page.getByRole('button', { name: /正在检查更新/ })
        await pending.waitFor()
        assert(await pending.isDisabled())
        finishCheck?.()
        versionGate = undefined
      }
      const feedback = page
        .getByRole('dialog')
        .getByText(offline ? '无法连接版本服务，请检查网络后重试。' : '当前已是最新版本', { exact: true })
      await feedback.waitFor()
      assert(
        await feedback.evaluate((node) => {
          const rect = node.getBoundingClientRect()
          return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
        }),
        '检查结果应无需滚动即可看到',
      )
    }
    await page.keyboard.press('Escape')
    await page.goto(original)
    root = join(folder, 'dist')
    requests.length = 0
    await page.reload()
    await page.getByText('中间版本日志').waitFor({ timeout: 10000 })
    await page.getByText('新版验收日志').waitFor()
    assert(
      !requests.some((p) => p.startsWith('release-') || p.startsWith('assets/') || p.startsWith('models/')),
    )
    corrupt = true
    await button('更新').click()
    await page.getByText('正在更新至 v' + latest).waitFor()
    await page.keyboard.press('Escape')
    assert(
      await page
        .getByRole('dialog')
        .getByText('正在更新至 v' + latest)
        .isVisible(),
    )
    assert.equal(await button('稍后').count(), 0)
    assert(await page.locator('#root').evaluate((node) => node.hasAttribute('inert')))
    await page.getByText(/资源校验失败/).waitFor()
    await button('稍后').click()
    await page.getByRole('heading', { name: '初始项目', exact: true }).waitFor()
    assert.equal(page.url(), original)
    // 更新失败后旧版本仍可离线启动。再次联网后可以手动接受同一版本。
    await ctx.setOffline(true)
    await page.reload()
    await button('我的项目').click()
    await ctx.setOffline(false)
    await button('关于').click()
    await button('检查更新').click()
    await page.getByText('中间版本日志').waitFor()
    corrupt = false
    await button('更新').click()
    await page.getByRole('heading', { name: '我的项目', exact: true }).waitFor()
    await button('关于').click()
    await page.getByText('v' + latest + ' · 离线识别已就绪').waitFor()
    assert(!requests.some((p) => p.startsWith('models/')), '相同版本的模型应直接复用')
    await page.keyboard.press('Escape')
    await ctx.setOffline(true)
    await page.goto(original)
    await page.reload()
    await page.getByRole('heading', { name: '初始项目', exact: true }).waitFor()
    await page.getByLabel('选择视频或截图').setInputFiles(resolve('tests/fixtures/three-frames.mp4'))
    await button('全部开始').click()
    await page.getByText('已完成', { exact: true }).first().waitFor()
    // 已从其他标签页切换版本的用户，在本页直接启动新版时也能读到错过的日志。
    await page.evaluate(
      ({ base, version }) => {
        localStorage.setItem('planet:release:' + new URL(base, location.href).href + ':last', version)
      },
      { base, version: old.version },
    )
    await page.reload()
    await page.getByText('已更新至 v' + latest).waitFor()
    await page.getByText('中间版本日志').waitFor()
    await button('关闭').click()
    await page.reload()
    await page.getByRole('heading', { name: '初始项目', exact: true }).waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
  } catch (error) {
    console.error(
      '页面地址',
      page.url(),
      '界面',
      (await page.locator('body').textContent())?.slice(0, 1200),
      '最近的请求',
      requests.filter((p) => !p.includes('/icons/')).slice(-20),
    )
    throw error
  } finally {
    finishCheck?.()
    await ctx.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
})
