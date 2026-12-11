/** 为页面和 Worker 打包同版本资源，发布版本标记供初始化守卫检查。 */
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import tailwind from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import pkg from './package.json'
import models from './src/model-assets.json'
import releases from './src/pwa/releases.json'

const build = randomUUID()
export default defineConfig({
  define: { __BUILD_ID__: JSON.stringify(build) },
  plugins: [
    tailwind(),
    {
      name: 'release-version',
      async writeBundle({ dir }) {
        if (!dir) throw new Error('缺少发布目录')
        const versions = releases.map((release) => release.version)
        if (
          versions[0] !== pkg.version ||
          versions.some(
            (version, i) =>
              !/^\d+\.\d+\.\d+$/.test(version) ||
              (i > 0 && versions[i - 1].localeCompare(version, 'en', { numeric: true }) <= 0),
          ) ||
          releases.some((release) => !release.changes.length)
        )
          throw new Error('版本日志须按版本倒序排列，首项与 package.json 一致')
        const current = JSON.parse(await readFile(join(dir, 'catalog/current.json'), 'utf8'))
        const paths = [
          'index.html',
          'manifest.webmanifest',
          'catalog/current.json',
          `catalog/${current.sha}/catalog.json`,
        ]
        for (const folder of ['assets', 'icons']) {
          for (const path of await readdir(join(dir, folder))) paths.push(`${folder}/${path}`)
        }
        // 仅用户确认后才读取新版本资源清单。摘要防止部署切换时混用两个版本。
        const assets = await Promise.all(
          paths.map(async (path) => ({
            path,
            sha256: createHash('sha256')
              .update(await readFile(join(dir, path)))
              .digest('hex'),
          })),
        )
        await writeFile(
          join(dir, `release-${build}.json`),
          JSON.stringify({ build, version: pkg.version, assets, models }),
        )
        await writeFile(join(dir, 'version.json'), JSON.stringify({ build, version: pkg.version, releases }))
      },
    },
  ],
  optimizeDeps: {
    include: [
      'react-dom/client',
      'idb',
      'yaml',
      'mediabunny',
      'onnxruntime-web/webgpu',
      'clipper-lib',
      '@techstark/opencv-js',
      '@heroui/react',
      '@tanstack/react-virtual',
      'lucide-react',
    ],
  },
  worker: { format: 'es' },
  build: { target: 'es2022' },
})
