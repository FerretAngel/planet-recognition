/** 在 Chromium 中交错项目人工收集、素材回包与数据库提交，核对实时视图和重新打开的结果。 */
import { assert } from 'vitest'
import type { CatalogItem } from '../../src/catalog'
import type { LoadedProject } from '../../src/projects/types'
import type { FrameEvidence } from '../../src/recognition/types'
import type { ProjectItemResult } from '../../src/tasks/results'
import type { useRecognitionSession } from '../../src/ui/useRecognitionSession'
import { localUrl, serve, test } from '../browser-fixtures.ts'

/** 该测试页面由虚拟模块挂载的 React 会话及模拟 Worker 的消息通道。 */
declare const window: Window & {
  view: ReturnType<typeof useRecognitionSession>
  readProject(): Promise<LoadedProject>
  finish(status: string, fail?: boolean): void
  frame(item: CatalogItem, confidence?: number): FrameEvidence
  pushFrame(frame: FrameEvidence): void
  image(name: string): File
  plant: CatalogItem
  furniture: CatalogItem
  firstJob: string
  secondJob: string
  firstEvidence: ProjectItemResult
  failMark: boolean
}

test('实时证据与持久化结果一致，人工决定优先', async ({ browser }) => {
  const entry = 'virtual:project-live-check'
  const server = await serve({
    plugins: [
      {
        name: 'project-live-check',
        enforce: 'pre',
        resolveId(id) {
          if (id === entry) return `\0${entry}`
        },
        load(id) {
          if (id.endsWith('/src/tasks/scheduler.ts'))
            return `
          export class RecognitionTask {
            frames = []
            workerStates = []
            progress = {status:'initializing',completed:0,total:1,elapsedMs:80,workers:1}
            constructor(id,file,catalog,settings,notify) { this.id=id; this.notify=notify }
            run() {
              this.progress.status='running'
              this.bus=new BroadcastChannel('live-result-fixture')
              this.bus.onmessage=({data}) => {
                if(data.id !== this.id) return
                if(data.frame) { this.frames.push(data.frame); this.progress.completed++; this.notify(this.progress,data.frame) }
                if(data.finish) { self.failFinish=data.fail; this.finish(data.finish) }
              }
              this.notify(this.progress)
              return new Promise(resolve=>this.done=resolve)
            }
            finish(status) { this.progress.status=status; this.bus.close(); this.done(this.progress) }
            stop() { this.finish('stopped') }
          }`
          if (id.endsWith('/src/projects/database.ts'))
            return `
          import { executeData as store } from '/src/projects/database.ts?real'
          export function executeData(action,step) {
            if(self.failFinish && action.op==='progress' && action.status==='finished') {
              self.failFinish=false
              throw Error('模拟素材收尾写入失败')
            }
            return store(action,step)
          }`
          if (id !== `\0${entry}`) return
          return `
          import { createElement } from 'react'
          import { createRoot } from 'react-dom/client'
          import { useRecognitionSession } from '/src/ui/useRecognitionSession.ts'
          import { loadCatalog } from '/src/catalog.ts'
          import { createProject,loadProject } from '/src/projects/index.ts'
          const catalog = await loadCatalog()
          const project = await createProject(catalog)
          window.readProject = () => loadProject(project.id)
          const bus = new BroadcastChannel('live-result-fixture')
          window.pushFrame = frame => bus.postMessage({id:window.view.activeId,frame})
          window.finish = (finish,fail=false) => bus.postMessage({id:window.view.activeId,finish,fail})
          function Probe() {
            window.view = useRecognitionSession({id:project.id,catalog})
            return createElement('div')
          }
          createRoot(document.querySelector('#root')).render(createElement(Probe))
        `
        },
      },
    ],
  })
  const page = await browser.newPage()
  page.on('pageerror', (error) => console.error('页面异常', error))
  await page.route('**/project-live-check', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div id="root"></div><script type="module" src="/@id/__x00__virtual:project-live-check"></script>',
    }),
  )
  // 只控制回包时刻。项目创建、素材和证据读写、人工决定使用实际数据库。
  await page.route('**/src/projects/index.ts*', (route) => {
    if (new URL(route.request().url()).searchParams.has('impl')) return route.continue()
    return route.fulfill({
      contentType: 'text/javascript',
      body: `
      export * from '/src/projects/index.ts?impl'
      import * as store from '/src/projects/index.ts?impl'
      export async function setCollected(...args) {
        if(window.failMark) throw Error('模拟人工标记保存失败')
        return store.setCollected(...args)
      }
`,
    })
  })
  await page.goto(new URL('project-live-check', localUrl(server)).href)
  await page.waitForFunction(() => !!window.view?.project)
  const ids = await page.evaluate(async () => {
    const { view } = window
    const furniture = view.catalog.items.find((item) => item.category === 'furniture')
    const plant = view.catalog.items.find((item) => item.category === 'plants')
    if (!furniture || !plant) throw new Error('测试词库缺少家具或植物')
    const canvas = new OffscreenCanvas(16, 16)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法取得测试画布的 2D 上下文')
    ctx.fillStyle = 'red'
    ctx.fillRect(0, 0, 16, 16)
    const blob = await canvas.convertToBlob()
    window.image = (name) => new File([blob], name, { type: 'image/png' })
    window.frame = (item, confidence = 0.95) => ({
      index: 0,
      timestampUs: 0,
      lines: [
        {
          text: item.name,
          normalized: item.name,
          confidence,
          detectionConfidence: 1,
          match: 'exact',
          candidateIds: [item.id],
          distance: 0,
          ignoredReason: null,
          alsoGroupTitle: false,
          icon: {
            status: 'colored',
            reason: null,
            xyxy: [0, 0, 2, 2],
            coverage: 1,
            backgroundFraction: 0,
            saturatedFraction: 1,
            spacingSource: 'row',
            spacing: 4,
            labelHeight: 1,
          },
          polygon: [
            [0, 0],
            [4, 0],
            [4, 1],
            [0, 1],
          ],
        },
      ],
    })
    const { ProjectResultIndex } = await import('/src/tasks/results.ts')
    const index = new ProjectResultIndex(view.catalog)
    if (!index.add('furniture', window.frame(furniture), view.settings)) throw Error('家具识别证据未进入索引')
    window.plant = plant
    window.furniture = furniture
    await view.setCollected(furniture.id, true)
    await view.addFiles([window.image('一.png'), window.image('二.png')])
    return { furniture: furniture.id, plant: plant.id }
  })
  await page.evaluate(() =>
    window.view.control(
      'start',
      window.view.assets.map((a) => a.id),
    ),
  )
  await page.waitForFunction(() => window.view.progress?.status === 'running')
  await page.evaluate(() => {
    if (!window.view.activeId) throw new Error('第一个识别任务未启动')
    window.firstJob = window.view.activeId
    window.pushFrame(window.frame(window.plant, 0.89))
  })
  await page.waitForFunction(() => window.view.results.has(window.plant.id))
  await page.evaluate(async () => {
    const result = window.view.results.get(window.plant.id)
    if (!result) throw new Error('第一个任务缺少植物识别证据')
    window.firstEvidence = result
    await window.view.setCollected(window.plant.id, false)
    window.finish('finished')
  })
  await page.waitForFunction(
    () =>
      window.view.activeId &&
      window.view.activeId !== window.firstJob &&
      window.view.progress?.status === 'running',
  )
  await page.evaluate(() => {
    if (!window.view.activeId) throw new Error('第二个识别任务未启动')
    window.secondJob = window.view.activeId
    window.pushFrame(window.frame(window.plant, 0.98))
    window.finish('finished', true)
  })
  await page.waitForFunction(() => !window.view.running && window.view.unsavedIds.size === 1)
  // Wiki 手账只导出已提交的收集状态，保存失败时用户可重试证据写入。
  assert.strictEqual(await page.evaluate(() => window.view.writeExport()), false)
  await page.waitForFunction(() => window.view.results.get(window.plant.id)?.observations.length === 2)
  const combined = await page.evaluate(async () => {
    const { view, plant, furniture } = window
    const old = window.firstEvidence.observations
    const result = view.results.get(plant.id)
    if (!result) throw new Error('缺少合并后的植物识别结果')
    const current = result.observations
    if (!(await view.retrySave(window.secondJob))) throw Error(window.view.error)
    const loaded = await window.readProject()
    return {
      labels: loaded.assets.map((a) => [a.name, a.status, a.frameCount]),
      collected: loaded.summary.collectedCount,
      manual: loaded.overrides,
      recognizedFurniture: view.results.has(furniture.id),
      effective: view.isCollected(plant.id),
      auto: result.autoCollected,
      current: current.map((o) => o.assetId),
      scores: current.map((o) => o.line.confidence),
      old: old.length,
      first: old[0].assetId,
      second: window.secondJob,
    }
  })
  assert.deepEqual(combined.labels, [
    ['一.png', 'finished', 1],
    ['二.png', 'finished', 1],
  ])
  assert.strictEqual(combined.collected, 1)
  assert.strictEqual(combined.manual[ids.plant], false)
  assert.strictEqual(combined.manual[ids.furniture], true)
  assert.strictEqual(combined.recognizedFurniture, false)
  assert.strictEqual(combined.effective, false)
  assert.strictEqual(combined.auto, true)
  assert.deepEqual(combined.current, [combined.second, combined.first])
  assert.deepEqual(combined.scores, [0.98, 0.89])
  assert.strictEqual(combined.old, 1)
  await page.evaluate(async () => {
    window.failMark = true
    await window.view.setCollected(window.plant.id, true)
    window.failMark = false
    await window.view.addFiles([window.image('停止.png'), window.image('继续.png')])
  })
  await page.evaluate(() => window.view.control('start', [window.view.assets[2].id]))
  await page.waitForFunction(() => window.view.progress?.status === 'running')
  await page.evaluate(() => window.view.control('stop', [window.view.assets[2].id]))
  await page.waitForFunction(() => !window.view.running)
  assert.deepEqual(await page.evaluate(() => window.view.assets.map((a) => a.status)), [
    'finished',
    'finished',
    'stopped',
    'ready',
  ])
  assert.strictEqual(await page.evaluate(() => window.view.isCollected(window.plant.id)), false)
  await page.evaluate(() => window.view.control('start', [window.view.assets[3].id]))
  await page.waitForFunction(
    () => window.view.activeId === window.view.assets[3].id && window.view.progress?.status === 'running',
  )
  await page.evaluate(() => window.finish('error'))
  await page.waitForFunction(() => !window.view.running && window.view.assets[3].status === 'error')
  const restored = await page.evaluate(async () => {
    const db = await window.readProject()
    return {
      manual: db.overrides,
      collected: db.summary.collectedCount,
      statuses: db.assets.map((a) => a.status),
      independent: db.assets[0].id !== db.assets[1].id,
    }
  })
  assert.strictEqual(restored.manual[ids.plant], false)
  assert.strictEqual(restored.collected, 1)
  assert(restored.independent)
  assert.deepEqual(restored.statuses, ['finished', 'finished', 'stopped', 'error'])
  console.log(
    '项目实时证据、双截图来源、人工取消后新增证据、家具识别与手动收集、失败回滚/收尾重试、独立停止及手动入队全部通过。',
  )
})
