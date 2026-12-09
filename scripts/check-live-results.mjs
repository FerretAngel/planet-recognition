/** 在 Chromium 中交错项目人工收集、素材回包与数据库提交，核对实时视图和重新打开的结果。 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const entry = 'virtual:project-live-check'
const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'error',
  plugins: [{ name: 'project-live-check', resolveId(id) { if (id === entry) return '\0' + entry },
    load(id) {
      if (id !== '\0' + entry) return
      return `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { useRecognitionSession } from '/src/ui/useRecognitionSession.ts'
        import { loadCatalog } from '/src/catalog.ts'
        import { createProject,loadProject } from '/src/projects/index.ts'
        const catalog = await loadCatalog()
        const project = await createProject(catalog)
        window.readProject = () => loadProject(project.id)
        function Probe() {
          window.view = useRecognitionSession({id:project.id,catalog})
          return createElement('div', {}, createElement('canvas', {ref:window.view.previewCanvas}), createElement('span', {ref:window.view.previewStamp}))
        }
        createRoot(document.querySelector('#root')).render(createElement(Probe))
      `
    } }],
})
let browser
try {
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage()
  page.on('pageerror', error => console.error('页面异常', error))
  await page.route('**/project-live-check', route => route.fulfill({ contentType: 'text/html',
    body: '<div id="root"></div><script type="module" src="/@id/__x00__virtual:project-live-check"></script>' }))
  // 只控制回包时刻。项目创建、素材和证据读写、人工决定使用实际数据库。
  await page.route('**/src/tasks/scheduler.ts*', route => route.fulfill({ contentType: 'text/javascript', body: `
    export class RecognitionTask {
      constructor(id,file,catalog,settings,notify,dispatch,kind) {
        Object.assign(this,{id,notify,dispatch,kind,frames:[],progress:{status:'initializing',completed:0,total:1,elapsedMs:80,workers:1}})
        window.job = this
      }
      run() { this.set('running'); return new Promise(resolve=>this.done=resolve) }
      set(status) { this.progress={...this.progress,status}; this.notify(this.progress) }
      pause(){ this.set('paused') }
      resume(){ this.set('running') }
      stop(){ this.finish('stopped') }
      push(frame) { this.frames.push(frame); this.progress.completed=this.frames.length; this.notify(this.progress,frame) }
      finish(status) { this.set(status); this.done(this.progress) }
    }` }))
  await page.route('**/src/projects/index.ts*', route => {
    if (new URL(route.request().url()).searchParams.has('impl')) return route.continue()
    return route.fulfill({ contentType:'text/javascript', body: `
      export * from '/src/projects/index.ts?impl'
      import * as store from '/src/projects/index.ts?impl'
      export async function setCollected(...args) {
        if(window.failMark) throw Error('模拟人工标记保存失败')
        return store.setCollected(...args)
      }
      export async function saveAssetProgress(...args) {
        if(window.failFinish && args[2]==='finished') throw Error('模拟素材收尾写入失败')
        return store.saveAssetProgress(...args)
      }` })
  })
  await page.goto(new URL('project-live-check', server.resolvedUrls.local[0]).href)
  await page.waitForFunction(() => !!window.view?.project)
  const ids = await page.evaluate(async () => {
    const {view} = window
    const furniture = view.catalog.items.find(item => item.category === 'furniture')
    const plant = view.catalog.items.find(item => item.category === 'plants')
    const canvas = new OffscreenCanvas(16,16)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'red'; ctx.fillRect(0,0,16,16)
    const blob = await canvas.convertToBlob()
    window.image = name => new File([blob], name, {type:'image/png'})
    window.frame = (item,confidence=.95) => ({index:0,timestampUs:0,lines:[{text:item.name,normalized:item.name,confidence,
      detectionConfidence:1,match:'exact',candidateIds:[item.id],distance:0,ignoredReason:null,alsoGroupTitle:false,
      icon:{status:'colored',reason:null,xyxy:[0,0,2,2],coverage:1,backgroundFraction:0,saturatedFraction:1,
        spacingSource:'row',spacing:4,labelHeight:1},polygon:[[0,0],[4,0],[4,1],[0,1]]}]})
    const {ProjectResultIndex} = await import('/src/tasks/results.ts')
    const index = new ProjectResultIndex(view.catalog)
    if (index.add('manual-only',window.frame(furniture),view.settings)) throw Error('家具进入了自动证据索引')
    window.plant = plant; window.furniture = furniture
    await view.setCollected(furniture.id,true)
    await view.addFiles([window.image('一.png'),window.image('二.png')])
    return {furniture:furniture.id,plant:plant.id}
  })
  await page.waitForFunction(() => window.job?.done && window.view.activeId===window.job.id)
  await page.evaluate(() => {
    window.job.push(window.frame(window.plant,.89))
    window.view.pause()
  })
  await page.waitForFunction(() => window.view.progress?.status==='paused' && window.view.results.has(window.plant.id))
  await page.evaluate(async () => {
    window.firstJob = window.job.id
    window.firstEvidence = window.view.results.get(window.plant.id)
    await window.view.setCollected(window.plant.id,false)
    window.view.resume()
    window.job.finish('finished')
  })
  await page.waitForFunction(() => window.job?.done && window.job.id!==window.firstJob)
  await page.evaluate(() => {
    window.failFinish=true
    const next = window.frame(window.plant,.98)
    window.job.push(next)
    window.job.finish('finished')
  })
  await page.waitForFunction(() => !window.view.running && window.view.unsavedIds.size===1)
  // 即使存储连续失败，备份仍包括内存中的最后一份素材证据。
  const download = page.waitForEvent('download')
  assert(await page.evaluate(() => window.view.writeExport(true)))
  const backup = JSON.parse(await readFile(await (await download).path(),'utf8'))
  assert.deepEqual(backup.assets.map(asset=>[asset.status,asset.frames.length]),[['finished',1],['finished',1]])
  assert.equal(backup.project.overrides[ids.plant],false)
  await page.waitForFunction(() => window.view.backedUpUnsaved && window.view.unsavedIds.size===1)
  const combined = await page.evaluate(async () => {
    const {view,plant,furniture} = window
    const old = window.firstEvidence.observations
    const current = view.results.get(plant.id).observations
    window.failFinish = false
    if(!await view.retrySave(window.job.id)) throw Error(window.view.error)
    const loaded = await window.readProject()
    return {
      labels:loaded.assets.map(a=>[a.name,a.status,a.frameCount]), collected:loaded.summary.collectedCount,
      manual:loaded.overrides,recognizedFurniture:view.results.has(furniture.id),effective:view.isCollected(plant.id),
      auto:view.results.get(plant.id).autoCollected,current:current.map(o=>o.assetId),scores:current.map(o=>o.line.confidence),
      old:old.length,first:old[0].assetId,second:window.job.id,
    }
  })
  assert.deepEqual(combined.labels,[['一.png','finished',1],['二.png','finished',1]])
  assert.equal(combined.collected,1)
  assert.equal(combined.manual[ids.plant],false)
  assert.equal(combined.manual[ids.furniture],true)
  assert.equal(combined.recognizedFurniture,false)
  assert.equal(combined.effective,false)
  assert.equal(combined.auto,true)
  assert.deepEqual(combined.current,[combined.second,combined.first])
  assert.deepEqual(combined.scores,[.98,.89])
  assert.equal(combined.old,1)
  await page.evaluate(async () => {
    window.failMark=true
    await window.view.setCollected(window.plant.id,true)
    window.failMark=false
    await window.view.addFiles([window.image('停止.png'),window.image('继续.png')])
  })
  await page.waitForFunction(() => window.view.activeId===window.job.id && window.job.done && window.view.assets.length===4)
  await page.evaluate(()=>{window.view.stop()})
  await page.waitForFunction(()=>!window.view.running)
  assert.deepEqual(await page.evaluate(()=>window.view.assets.map(a=>a.status)),['finished','finished','stopped','queued'])
  assert.equal(await page.evaluate(()=>window.view.isCollected(window.plant.id)),false)
  await page.evaluate(()=>{ void window.view.start() })
  await page.waitForFunction(()=>window.view.activeId===window.view.assets[3].id && window.job.done && window.job.id===window.view.activeId)
  await page.evaluate(()=>window.job.finish('error'))
  await page.waitForFunction(()=>!window.view.running && window.view.assets[3].status==='error')
  const restored = await page.evaluate(async () => {
    const db = await window.readProject()
    return { manual:db.overrides, collected:db.summary.collectedCount, statuses:db.assets.map(a=>a.status), independent:db.assets[0].id!==db.assets[1].id }
  })
  assert.equal(restored.manual[ids.plant],false)
  assert.equal(restored.collected,1)
  assert(restored.independent)
  assert.deepEqual(restored.statuses,['finished','finished','stopped','error'])
  console.log('项目实时证据、双截图来源、人工取消后新增证据、家具仅手动、失败回滚/收尾重试、暂停停止及排队恢复全部通过。')
} finally {
  await browser?.close()
  await server.close()
}
