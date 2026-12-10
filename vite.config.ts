/** 为页面和 Worker 打包同版本资源，发布版本标记供初始化守卫检查。 */
import { randomUUID } from 'node:crypto'
import tailwind from '@tailwindcss/vite'
import { defineConfig } from 'vite'

const build = randomUUID()
export default defineConfig({
  define: { __BUILD_ID__: JSON.stringify(build) },
  plugins: [
    tailwind(),
    {
      name: 'release-version',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build }) })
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
