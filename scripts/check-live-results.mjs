/** 验证增量聚合与草稿在新证据、暂停、终止及异步入库回调交错时保持一致。 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const harness = 'virtual:live-results-check'
const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'error',
  plugins: [{ name: 'live-results-check', resolveId(id) { if (id === harness) return '\0' + harness },
    load(id) {
      if (id !== '\0' + harness) return
      return `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { useRecognitionSession } from '/src/ui/useRecognitionSession.ts'
        import { loadCatalog } from '/src/catalog.ts'
        const catalog = await loadCatalog()
        const options = { catalog, setGuard: () => {}, replaceTask: () => {}, guarded: fn => fn() }
        function TestView() {
          const view = useRecognitionSession(options)
          window.view = view
          return createElement('div', {}, createElement('canvas', { ref: view.previewCanvas }), createElement('span', { ref: view.previewStamp }))
        }
        createRoot(document.querySelector('#root')).render(createElement(TestView))
      `
    } }],
})
let browser
try {
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage()
  await page.route('**/src/video.ts*', route => {
    if (new URL(route.request().url()).searchParams.has('original')) return route.continue()
    return route.fulfill({ contentType: 'text/javascript', body: `
      import { openVideo as openOriginal } from '/src/video.ts?original'
      export function openVideo(file,signal) {
        if (!window.holdVideo) return openOriginal(file,signal)
        signal.addEventListener('abort',()=>{window.readAborted=true})
        return new Promise(resolve=>{window.lateVideo=()=>resolve({input:{dispose:()=>{window.released=true}}})})
      }
    ` })
  })
  await page.route('**/live-results-check', route => route.fulfill({ contentType: 'text/html',
    body: '<input type="file"><div id="root"></div><script type="module" src="/@id/__x00__virtual:live-results-check"></script>' }))
  // 可控调度器让最后一次编辑与完成/失败发生在同一个渲染周期。
  await page.route('**/src/tasks/scheduler.ts*', route => route.fulfill({ contentType: 'text/javascript', body: `
    export class RecognitionTask {
      constructor(id,file,catalog,settings,notify,dispatch) {
        Object.assign(this,{id,settings,notify,dispatch,frames:[],progress:{status:'initializing',completed:0,total:null,workers:1,elapsedMs:12}})
        window.job=this
      }
      run(){ this.status('running'); return new Promise(resolve=>{this.end=resolve}) }
      status(status){ this.progress={...this.progress,status}; this.notify(this.progress) }
      push(frame){ this.frames.push(frame);this.progress={...this.progress,completed:this.frames.length};this.notify(this.progress,frame) }
      stop(){ this.finish('stopped') }
      finish(status){ this.status(status);this.end(this.progress) }
    }
  ` }))
  // 控制异步入库时机；IndexedDB 事务与空间错误另由 check:history 使用正式入口验证。
  await page.route('**/src/history/index.ts*', route => route.fulfill({ contentType: 'text/javascript', body: `
    export function saveTask(task) {
      window.written=task
      return new Promise((resolve,reject)=>{window.settle=(pass)=> pass?resolve({id:task.id,videoMeta:task.videoMeta,revision:1}):reject(Error('quota'))})
    }
    export async function saveEdits(id,edits,thresholds) {window.written={...window.written,edits,thresholds};return {id,videoMeta:window.written.videoMeta,revision:2}}
    export const exportBackup=()=>{}, exportSavedBackup=()=>{}, importBackup=()=>{}, loadTask=()=>{}, relinkVideo=()=>{}
  ` }))
  await page.goto(new URL('live-results-check', server.resolvedUrls.local[0]).href)
  await page.waitForFunction(() => !!window.view)
  const aggregate = await page.evaluate(async () => {
    const { ResultAccumulator, applyEdit, deriveResults, exportLit } = await import('/src/tasks/results.ts')
    const catalog = window.view.activeCatalog
    const [one, two] = catalog.items
    const makeLine = (item, confidence, match, pos = 0) => ({ text:item.name, normalized:item.name, confidence,
      detectionConfidence:1, match, candidateIds:[item.id],distance:0, ignoredReason:null,alsoGroupTitle:false,
      icon:{status:'colored'}, polygon:[[0,pos],[4,pos],[4,pos+1],[0,pos+1]] })
    const frame = (index,...lines) => ({ index, timestampUs:index * 1000, lines })
    const frames = [frame(2,makeLine(one,.93,'exact')),frame(0,makeLine(one,.96,'approximate')),
      frame(1,makeLine(one,.96,'exact',3),makeLine(two,.98,'exact')),frame(3,makeLine(one,.96,'exact',8))]
    const t = { high:.85,low:.5 }
    const acc = new ResultAccumulator(catalog,t)
    acc.add(frames[0])
    const initial = acc.snapshot()[0]
    for (const f of frames.slice(1)) acc.add(f)
    const all = acc.snapshot().find(c => c.itemId === one.id)
    const older = JSON.stringify(deriveResults(frames,catalog,t))
    if (JSON.stringify(acc.snapshot()) !== older) throw Error('历史重算与增量聚合有差异')
    const a = 'id:'+one.id, b = 'id:'+two.id
    const first = applyEdit({},[a],two.id,true)
    const second = applyEdit(first,[b],two.id,false)
    const third = applyEdit(second,[a],two.id,true)
    const excluded = applyEdit(third,[a],null,false)
    const outputs = [first, second, third, excluded].map(edits => exportLit(acc.snapshot(JSON.parse(JSON.stringify(edits))),catalog).items.map(i=>i.id))
    window.framesForTest = [frame(0,makeLine(one,.93,'exact')),frame(1,makeLine(two,.98,'exact')),frame(2,makeLine(one,.96,'exact'))]
    return { one:one.id,two:two.id, original:initial.observations.map(o=>o.index), ordered:all.observations.map(o=>o.index),outputs }
  })
  assert.deepEqual(aggregate.original,[2])
  assert.deepEqual(aggregate.ordered,[1,3,0,2])
  assert.deepEqual(aggregate.outputs,[[aggregate.two],[],[aggregate.two],[]])
  for (const terminal of ['finished','error','stopped','quota']) {
    await page.locator('input').setInputFiles(resolve('input/PixPin_2026-12-08_16-49-03.mp4'))
    await page.evaluate(() => { window.view.choose(document.querySelector('input').files[0],'video') })
    await page.waitForFunction(() => window.view.session && !window.view.task && !window.view.busy)
    await page.evaluate(() => { void window.view.start() })
    await page.waitForFunction(() => window.view.canEdit && window.view.running)
    await page.evaluate(() => {
      const input = new OffscreenCanvas(6,4)
      const context = input.getContext('2d')
      context.fillStyle = '#ff0000'; context.fillRect(0,0,6,4)
      const vf = new VideoFrame(input,{timestamp:123456})
      window.job.dispatch({frame:vf,index:13,timestampUs:123456});vf.close()
      const canvas = window.view.previewCanvas.current
      if (canvas.width !== 6 || canvas.getContext('2d').getImageData(1,1,1,1).data[0] !== 255
        || !window.view.previewStamp.current.textContent.includes('13')) throw Error('预览与分发帧不一致')
      window.job.push(window.framesForTest[0]); window.job.status('paused')
    })
    await page.waitForFunction(() => window.view.canEdit && window.view.progress.status==='paused' && window.view.cards.length===1)
    await page.evaluate(two => { const card=window.view.cards[0]; window.view.edit(card.sourceKeys,two,false)
      window.job.status('running'); window.job.push(window.framesForTest[1]); window.job.push(window.framesForTest[2]) },aggregate.two)
    await page.waitForFunction(two => window.view.progress.completed===3 && window.view.cards.length===1 && window.view.cards[0].itemId===two && !window.view.cards[0].lit,aggregate.two)
    await page.evaluate(terminal => {
      window.view.edit(window.view.cards[0].sourceKeys,null,false)
      window.job.finish(terminal==='quota'?'finished':terminal)
    },terminal)
    if (terminal==='quota' || terminal==='finished') {
      await page.waitForFunction(() => !!window.settle && !!window.view.busy)
      assert.deepEqual(await page.evaluate(() => window.written.edits),{})
      await page.evaluate(success => { window.settle(success); window.settle=undefined },terminal==='finished')
    }
    await page.waitForFunction(() => !!window.view.task && !window.view.busy && !window.view.running && window.view.dirty)
    const snapshot=await page.evaluate(() => ({ excluded:window.view.cards.every(c=>c.edited&&!c.lit&&c.itemId===null),stamp:window.view.previewStamp.current.textContent,raw:window.view.task.frames.length }))
    assert.deepEqual(snapshot,{excluded:true,stamp:'',raw:3})
    if(terminal==='finished') {
      await page.evaluate(async()=>window.view.save())
      assert.deepEqual(Object.values(await page.evaluate(()=>window.written.edits)),[{itemId:null,lit:false},{itemId:null,lit:false}])
    }
  }
  await page.evaluate(() => {
    window.holdVideo = true
    const timer = window.setTimeout
    window.setTimeout = function(handler, ms, ...args) {
      return timer.call(window, handler, ms === 30_000 ? 15 : ms, ...args)
    }
    window.view.choose(document.querySelector('input').files[0], 'video')
  })
  await page.waitForFunction(() => window.readAborted && !window.view.busy && window.view.error.includes('检查视频格式超时'))
  await page.evaluate(() => window.lateVideo())
  await page.waitForFunction(() => window.released && window.view.dirty)
  console.log('增量与历史重算、证据稳定排序、人工确认顺序、运行/暂停编辑、预览、四种结束路径及选片超时清理均通过')
} finally { await browser?.close(); await server.close() }
