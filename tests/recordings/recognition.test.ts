/** 从测试录屏解码固定帧，用正式浏览器推理入口校验文字、匹配与颜色。 */

import { writeFile } from 'node:fs/promises'
import { assert } from 'vitest'
import { localUrl, serve, test } from '../browser-fixtures.ts'
import { recordingPath } from '../recording.ts'

test('固定帧中的文字、候选和图标颜色与人工标注一致', async ({ browser }) => {
  const indices = [84, 250, 493, 697, 988, 1324, 1325, 1496, 1549]
  const server = await serve({
    optimizeDeps: {
      include: ['@techstark/opencv-js', 'clipper-lib', 'idb', 'mediabunny', 'onnxruntime-web/webgpu', 'yaml'],
    },
    logLevel: 'warn',
  })
  const page = await browser.newPage()
  page.on('pageerror', (error) => console.error(error.message))
  await page.goto(localUrl(server))
  await page.evaluate(() => {
    const input = document.createElement('input')
    input.id = 'regression-video'
    input.type = 'file'
    document.body.append(input)
  })
  await page.locator('#regression-video').setInputFiles(recordingPath)
  const frames = await page.evaluate(async (target) => {
    const { loadCatalog } = await import('/src/catalog.ts')
    const { loadModels } = await import('/src/models.ts')
    const { openVideo, readFrames } = await import('/src/video.ts')
    const { createOcrSessions } = await import('/src/runtime.ts')
    const { createFrameRecognizer } = await import('/src/recognition/index.ts')
    const sessions = await createOcrSessions(await loadModels(), false)
    const file = document.querySelector<HTMLInputElement>('#regression-video')?.files?.[0]
    if (!file) throw new Error('文件输入框缺少测试素材')
    const video = await openVideo(file)
    const result = []
    try {
      const recognize = await createFrameRecognizer(sessions, await loadCatalog())
      for await (const frame of readFrames(video)) {
        try {
          if (target.includes(frame.index)) result.push(await recognize(frame))
          if (result.length === target.length) break
        } finally {
          frame.frame.close()
        }
      }
      return result
    } finally {
      await sessions.release()
      video.input.dispose()
    }
  }, indices)
  if (process.env.FRAMES_OUTPUT) await writeFile(process.env.FRAMES_OUTPUT, JSON.stringify(frames, null, 2))
  const [farm, lilies, plant, misc, fish, firstCrab, nextCrab, dish, dessert] = frames.map(
    (frame) => frame.lines,
  )
  assert.deepEqual(
    frames.map((frame) => frame.index),
    indices,
  )
  assert.ok(
    farm.some((line) => line.normalized === '小麦2/5' && line.ignoredReason === 'placeholder_or_count'),
  )
  assert.ok(
    farm.some((line) => line.normalized === '辣椒' && line.ignoredReason === 'group_title_next_to_count'),
  )
  assert.ok(
    farm.some(
      (line) => line.candidateIds.includes(30215) && line.alsoGroupTitle && line.icon?.status === 'colored',
    ),
  )
  assert.ok(
    plant.some(
      (line) =>
        line.text === '龙舌兰从' &&
        line.match === 'approximate' &&
        line.distance === 1 &&
        line.candidateIds.includes(51002),
    ),
  )
  assert.ok(misc.some((line) => line.normalized === '竹子' && line.candidateIds.join(',') === '30109,50270'))
  assert.ok(dish.some((line) => line.candidateIds.includes(2010028) && line.icon?.status === 'colored'))
  assert.ok(
    dish.some((line) => line.candidateIds.includes(2010031) && line.icon?.status === 'low_saturation'),
  )
  // 分散在不同分类的浅色主体以及有细节的暖灰图标。
  for (const [lines, id] of [
    [lilies, 50195],
    [fish, 41012],
    [firstCrab, 43095],
    [nextCrab, 43095],
  ] as const) {
    assert.ok(
      lines.some(
        (line) =>
          line.candidateIds.includes(id) &&
          line.icon?.status === 'colored' &&
          line.icon.reason === 'localized_chroma',
      ),
      `浅色图标应保留颜色证据 ${id}`,
    )
  }
  for (const [lines, name] of [
    [dish, '鲜风龙虾锅'],
    [dish, '家常什锦砂锅'],
    [dessert, '香米糕'],
    [dessert, '草莓奶蛋糕'],
  ] as const) {
    assert.ok(
      lines.some((line) => line.normalized === name && line.icon?.status === 'low_saturation'),
      `灰色菜肴应保持未点亮 ${name}`,
    )
  }
  for (const [lines, id, expected] of [
    [farm, 30215, [278, 173, 355, 246]],
    [dish, 2010028, [112, 226, 188, 299]],
    [dish, 2010031, [278, 227, 354, 300]],
  ] as const) {
    const region = lines.find((line) => line.candidateIds.includes(id))?.icon?.xyxy
    assert.ok(region, `缺少图标窗口 ${id}`)
    assert.ok(
      region.every((edge, i) => Math.abs(edge - expected[i]) <= 2),
      `图标窗口漂移 ${id}`,
    )
  }
  for (const frame of frames) console.log('帧 %d，%d 行 OCR 证据', frame.index, frame.lines.length)
})
