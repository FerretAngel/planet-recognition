/** 在真实 Chromium 中检查本地录屏逐帧读取、模型缓存和两段推理。 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const videoPath = resolve(process.argv[2] ?? 'input/PixPin_2026-12-08_16-49-03.mp4')
const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false },
  optimizeDeps: { include: ['idb', 'yaml', 'mediabunny', 'onnxruntime-web/webgpu'] },
  logLevel: 'warn' })
let browser
try {
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage()
  page.on('pageerror', error => console.error(error.message))
  await page.goto(server.resolvedUrls.local[0])
  await page.evaluate(() => {
    const file = document.createElement('input')
    file.type = 'file'
    file.id = 'foundation-video'
    document.body.append(file)
  })
  await page.locator('#foundation-video').setInputFiles(videoPath)
  const result = await page.evaluate(async () => {
    const { openVideo, readFrames, getEvidenceFrame } = await import('/src/video.ts')
    const { loadModels } = await import('/src/models.ts')
    const { createOcrSessions, Tensor } = await import('/src/runtime.ts')
    const file = document.getElementById('foundation-video').files[0]
    const video = await openVideo(file)
    const models = await loadModels()
    const sessions = await createOcrSessions(models, false)
    try {
      // 用第一帧的真实像素作为推理连通性检查；完整几何预处理由单帧阶段验证。
      const frames = readFrames(video)
      const { value: first } = await frames.next()
      const canvas = new OffscreenCanvas(320, 192)
      const context = canvas.getContext('2d', { willReadFrequently: true })
      context.drawImage(first.frame, 0, 0, 320, 192)
      first.frame.close()
      await frames.return()
      const shapes = []
      for (const [height, session] of [[192, sessions.detection], [48, sessions.recognition]]) {
        const rgba = context.getImageData(0, 0, 320, height).data
        const area = 320 * height
        const values = new Float32Array(3 * area)
        for (let c = 0; c < 3; c++) {
          for (let i = 0; i < area; i++) values[c * area + i] = rgba[i * 4 + 2 - c] / 127.5 - 1
        }
        const input = new Tensor('float32', values, [1, 3, height, 320])
        const output = await session.run({ [session.inputNames[0]]: input })
        const tensor = output[session.outputNames[0]]
        shapes.push(tensor.dims)
        const data = tensor.data
        if (!data.length || !Number.isFinite(data[0])) throw new Error('推理结果无效')
        input.dispose()
        for (const value of Object.values(output)) value.dispose()
      }
      const evidence = await getEvidenceFrame(file, first.timestampUs)
      const size = [evidence.width, evidence.height]
      evidence.close()
      let decoded = 0
      for await (const frame of readFrames(video)) {
        if (frame.index !== decoded++) throw new Error('帧号不连续')
        frame.frame.close()
      }
      return { provider: sessions.provider, decoded, first: first.index, timestampUs: first.timestampUs, size,
        dictionarySize: models.dictionary.length, shapes }
    } finally {
      await sessions.release()
      video.input.dispose()
    }
  })
  assert.equal(result.first, 0)
  assert.equal(result.dictionarySize, 18385)
  assert.equal(result.shapes[1].at(-1), result.dictionarySize)
  if (!process.argv[2]) {
    assert.equal(result.decoded, 1838)
    assert.deepEqual(result.size, [1152, 648])
  }
  console.log(JSON.stringify(result, null, 2))
} finally {
  await browser?.close()
  await server.close()
}
