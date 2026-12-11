/** 在真实 Chromium 中检查本地录屏逐帧读取、模型缓存和两段推理。 */
import { assert } from 'vitest'
import { localUrl, serve, test } from '../browser-fixtures.ts'
import { recordingPath } from '../recording.ts'

test('解码录屏、加载模型并按时间戳回看原帧', async ({ browser }) => {
  const server = await serve({
    optimizeDeps: { include: ['idb', 'yaml', 'mediabunny', 'onnxruntime-web/webgpu'] },
    logLevel: 'warn',
  })
  const page = await browser.newPage()
  page.on('pageerror', (error) => console.error(error.message))
  await page.goto(localUrl(server))
  await page.evaluate(() => {
    const file = document.createElement('input')
    file.type = 'file'
    file.id = 'foundation-video'
    document.body.append(file)
  })
  await page.locator('#foundation-video').setInputFiles(recordingPath)
  const result = await page.evaluate(async () => {
    const { openVideo, readFrames, getEvidenceFrame } = await import('/src/video.ts')
    const { loadModels } = await import('/src/models.ts')
    const { createOcrSessions, Tensor } = await import('/src/runtime.ts')
    const file = document.querySelector<HTMLInputElement>('#foundation-video')?.files?.[0]
    if (!file) throw new Error('文件输入框缺少测试素材')
    const video = await openVideo(file)
    const models = await loadModels()
    const sessions = await createOcrSessions(models, false)
    try {
      // 用第一帧的真实像素作为推理连通性检查；完整几何预处理由单帧阶段验证。
      const frames = readFrames(video)
      const firstFrame = await frames.next()
      if (firstFrame.done) throw new Error('测试视频没有可解码帧')
      const first = firstFrame.value
      const canvas = new OffscreenCanvas(320, 192)
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('无法取得测试画布的 2D 上下文')
      context.drawImage(first.frame, 0, 0, 320, 192)
      first.frame.close()
      await frames.return(undefined)
      const shapes = []
      for (const [height, session] of [
        [192, sessions.detection],
        [48, sessions.recognition],
      ] as const) {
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
      return {
        provider: sessions.provider,
        decoded,
        first: first.index,
        timestampUs: first.timestampUs,
        size,
        dictionarySize: models.dictionary.length,
        shapes,
      }
    } finally {
      await sessions.release()
      video.input.dispose()
    }
  })
  assert.ok(result.decoded > 0)
  assert.ok(result.size.every((edge) => edge > 0))
  assert.strictEqual(result.first, 0)
  assert.strictEqual(result.dictionarySize, 18385)
  assert.strictEqual(result.shapes[1].at(-1), result.dictionarySize)
  if (!process.env.RECORDING_PATH) {
    assert.strictEqual(result.decoded, 1838)
    assert.deepEqual(result.size, [1152, 648])
  }
  console.log(JSON.stringify(result, null, 2))
})
