/** 在真实浏览器验证任务事务、备份往返、并发编辑和录屏重关联。 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [{ name: 'history-test-page', configureServer(app) {
    app.middlewares.use('/__history-test', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<input type="file">') })
  } }] })
let browser
try {
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage()
  const origin = server.resolvedUrls.local[0]
  await page.goto(origin + '__history-test')
  const path = resolve(process.argv[2] || 'input/PixPin_2026-12-08_16-49-03.mp4')
  await page.locator('input').setInputFiles(path)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: new URL(origin).origin, quotaSize: 4 * 1024 * 1024 })
  const first = await page.evaluate(async () => {
    const history = await import('/src/history/index.ts')
    const { loadCatalog } = await import('/src/catalog.ts')
    const { openVideo, readFrames, findEvidenceSample } = await import('/src/video.ts')
    const catalog = await loadCatalog()
    const video = document.querySelector('input').files[0]
    const media = await openVideo(video)
    const frames = []
    let last
    for await (const decoded of readFrames(media)) {
      const frame = { index: decoded.index, timestampUs: decoded.timestampUs, lines: [] }
      decoded.frame.close()
      if (decoded.index < 2) frames.push(frame)
      last = frame
    }
    if (!last || last.index < 2) throw new Error('回归录屏至少需要三帧')
    frames.push(last)
    for (const frame of frames) {
      const sample = await findEvidenceSample(media, frame.timestampUs)
      if (sample.microsecondTimestamp !== frame.timestampUs) throw new Error('证据帧时间戳不一致')
      sample.close()
    }
    let rejectedInBetween = false
    try {
      const wrong = await findEvidenceSample(media, frames[1].timestampUs + 2)
      wrong.close()
    } catch { rejectedInBetween = true }
    if (!rejectedInBetween) throw new Error('帧间时间戳应拒绝回看')
    const id = catalog.items[0].id
    const task = { id: crypto.randomUUID(), createdAt: Date.now(), status: 'stopped', elapsedMs: 35, catalogSha: catalog.sha,
      modelVersion: 'test-historical-model', videoMeta: { name: video.name, size: video.size, type: video.type, width: media.width,
        height: media.height, duration: media.duration }, settings: { high: 0.8, low: 0.4, workers: 1 },
      thresholds: { high: 0.8, low: 0.4 }, edits: {}, frames }
    media.input.dispose()
    window.fixture = { task, id, catalog }
    let rejected = false
    const quotaVideo = video.size > 8 * 1024 * 1024 ? video : new Blob([video, new Uint8Array(8 * 1024 * 1024)])
    const quotaTask = { ...task, videoMeta: { ...task.videoMeta, size: quotaVideo.size } }
    try { await history.saveTask(quotaTask, quotaVideo) } catch (error) { rejected = /空间不足/.test(error.message) }
    return [rejected, (await history.listTasks()).length, (await history.exportBackup(task, catalog)).size]
  })
  assert.equal(first[0], true, '配额异常应可识别')
  assert.equal(first[1], 0, '失败事务不应留下历史')
  assert.ok(first[2] > 0, '入库失败仍可导出')
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: new URL(origin).origin, quotaSize: 400 * 1024 * 1024 })
  const ids = await page.evaluate(async () => {
    const api = await import('/src/history/index.ts')
    const { task, id, catalog } = window.fixture
    const video = document.querySelector('input').files[0]
    const original = await api.saveTask(task, video)
    const source = await api.loadTask(original.id)
    if (source.video?.size !== video.size || !source.task.videoMeta.sha256) throw new Error('原片没有保存')
    const edits = { ['id:' + id]: { itemId: id, lit: true } }
    const thresholds = { high: 0.92, low: 0.51 }
    const saved = await api.saveEdits(task.id, edits, thresholds, original.revision)
    if (saved.litCount !== 1 || saved.revision !== 2 || saved.bytes.video !== video.size) throw new Error('人工修改未持久化')
    let conflicts = 0
    try { await api.saveEdits(task.id, {}, thresholds, original.revision) } catch { conflicts++ }
    try { await api.saveTask(task, video) } catch { conflicts++ }
    if (conflicts !== 2) throw new Error('并发保存覆盖了原记录')
    const restored = await api.loadTask(task.id)
    const backup = await api.exportSavedBackup(task.id, restored.task.edits, restored.task.thresholds)
    const imported = await api.importBackup(backup)
    if (imported.id === task.id || imported.bytes.video || imported.litCount !== 1) throw new Error('导入应建立独立记录')
    const copy = await api.loadTask(imported.id)
    if (copy.video || copy.task.settings.high !== 0.8 || copy.task.thresholds.high !== 0.92
      || copy.task.frames[0].timestampUs !== 0 || copy.catalog.sha !== catalog.sha) throw new Error('备份还原不完整')

    const json = JSON.parse(await backup.text())
    let damaged = 0
    for (const file of [new Blob(['oops']), new Blob([JSON.stringify({ ...json, version: 999 })]),
      new Blob([JSON.stringify({ ...json, task: { ...json.task, frames: [{index:0,timestampUs:0,lines:[{}]}] } })])]) {
      try { await api.importBackup(file) } catch { damaged++ }
    }
    try { await api.exportBackup({ ...task, status: 'finished', frames: [] }, catalog) } catch { damaged++ }
    try { await api.relinkVideo(imported.id, new File(['wrong'], video.name)) } catch { damaged++ }
    if (damaged !== 5 || (await api.listTasks()).length !== 2) throw new Error('损坏数据污染了历史')
    const attached = await api.relinkVideo(imported.id, video)
    if (attached.bytes.video !== video.size) throw new Error('关联原片失败')
    const oldSha = 'ab'.repeat(20)
    const oldCatalog = { ...catalog, sha: oldSha, items: catalog.items.map(item => ({ ...item, icon: item.icon.replace(catalog.sha, oldSha) })) }
    const historic = await api.importBackup(new Blob([JSON.stringify({ ...json, catalog: oldCatalog, task: { ...json.task, catalogSha: oldSha } })]))
    if ((await api.loadTask(historic.id)).catalog.sha !== oldSha) throw new Error('迁移时应保留旧版词库')
    return { original: task.id, imported: imported.id, historic: historic.id, oldSha }
  })
  await page.reload()
  const result = await page.evaluate(async ids => {
    const api = await import('/src/history/index.ts')
    const { getEvidenceFrame } = await import('/src/video.ts')
    const task = await api.loadTask(ids.imported)
    const times = []
    for (const frame of task.task.frames) {
      const image = await getEvidenceFrame(task.video, frame.timestampUs)
      if (image.width !== task.task.videoMeta.width || image.height !== task.task.videoMeta.height) throw new Error('证据尺寸错误')
      image.close()
      times.push(frame.timestampUs)
    }
    await api.deleteTask(ids.original)
    const left = await api.listTasks()
    const archived = await api.loadTask(ids.historic)
    const storage = await api.storageUsage()
    return { times, video: task.summary.bytes.video, edited: task.summary.litCount, remaining: left.length,
      historySha: archived.catalog.sha, catalogs: storage.catalogs }
  }, ids)
  assert.equal(result.times.length, 3)
  assert.ok(result.times[0] < result.times[1] && result.times[1] < result.times[2])
  assert.equal(result.edited, 1)
  assert.equal(result.remaining, 2)
  assert.equal(result.historySha, ids.oldSha)
  assert.ok(result.catalogs > 0 && result.video > 0)
  console.log('历史事务、配额失败恢复、导入导出、损坏拒绝、旧版词库与原片重关联通过', result)
} finally { await browser?.close(); await server.close() }
