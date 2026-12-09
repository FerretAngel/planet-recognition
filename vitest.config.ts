/** 常规测试使用仓库内的公共样本，acceptance 模式读取维护者的本地录屏和证据。 */
import { defineConfig } from 'vitest/config'

export default defineConfig(({ mode }) => {
  const acceptance = mode === 'acceptance'
  const browserProjects = acceptance ? ['recordings', 'evidence'] : ['browser']
  const projects: import('vitest/config').TestProjectConfiguration[] = browserProjects.map((name) => ({
    test: {
      name,
      include: [`tests/${name}/**/*.test.ts`],
      testTimeout: name === 'evidence' ? 3_600_000 : 180_000,
      // 让 Chromium 解析 Playwright 回调中的模块路径。
      execArgv: ['--experimental-strip-types'],
      experimental: { viteModuleRunner: false, nodeLoader: false },
    },
  }))
  if (!acceptance) projects.unshift({ test: { name: 'unit', include: ['tests/unit/**/*.test.ts'] } })
  // 浏览器场景共享 Vite 预构建缓存和本机解码资源。
  return { test: { projects, fileParallelism: false } }
})
