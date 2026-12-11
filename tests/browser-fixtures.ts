/** 为 Vitest 浏览器场景管理 Chromium、临时目录和 Vite 服务的生命周期。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'
import { test as base, onTestFinished } from 'vitest'

export const test = base.extend<{ browser: import('playwright-core').Browser; folder: string }>({
  // biome-ignore lint/correctness/noEmptyPattern: Vitest 通过参数解构识别 fixture 依赖，此处没有依赖。
  browser: async ({}, use) => {
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH,
      args: ['--disable-gpu'],
    })
    try {
      await use(browser)
    } finally {
      await browser.close()
    }
  },
  // biome-ignore lint/correctness/noEmptyPattern: Vitest 通过参数解构识别 fixture 依赖，此处没有依赖。
  folder: async ({}, use) => {
    const folder = await mkdtemp(join(tmpdir(), 'planet-test-'))
    try {
      await use(folder)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  },
})

/** 读取 Vite 实际监听的本地地址，包括预览站点的部署路径。
 * @param {import('vite').ViteDevServer | import('vite').PreviewServer} server 已启动的测试服务。
 * @returns {string} 浏览器可以访问的本地地址。
 */
export function localUrl(server: import('vite').ViteDevServer | import('vite').PreviewServer): string {
  const url = server.resolvedUrls?.local[0]
  if (!url) throw new Error('测试服务缺少可访问的本地地址')
  return url
}

/** 启动生产模块的开发服务，可追加场景专用的中间件或模块替身。
 * @param {import('vite').InlineConfig} [options] 用例需要的 Vite 配置。
 * @returns {Promise<import('vite').ViteDevServer>} 当前用例专用的开发服务。
 */
export async function serve(options: import('vite').InlineConfig = {}) {
  const server = await createServer({
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
    ...options,
  })
  onTestFinished(() => server.close())
  await server.listen()
  return server
}

/** 在临时端口提供已构建的应用。
 * @param {string} [base] 用例构建时使用的站点路径。
 * @returns {Promise<import('vite').PreviewServer>} 当前用例专用的静态服务。
 */
export async function previewSite(base = '/') {
  const server = await preview({ base, preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
  onTestFinished(() => server.close())
  return server
}
