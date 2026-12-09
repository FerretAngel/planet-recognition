/** 在 Chromium 的真实 IndexedDB 中验证项目隔离、素材累积、人工优先、空间与整项目备份。 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const server = await createServer({ logLevel: 'error', server:{host:'127.0.0.1',port:0,hmr:false},
  plugins:[{name:'project-store-check',configureServer(app) {
    app.middlewares.use('/__project-check',(_request,response) => {
      response.setHeader('Content-Type','text/html')
      response.end('<input type="file">')
    })
  }}] })
let browser
try {
  await server.listen()
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH})
  const page = await browser.newPage()
  const url = server.resolvedUrls.local[0]
  await page.goto(url + '__project-check')
  await page.locator('input').setInputFiles(resolve(process.argv[2] || 'input/PixPin_2026-12-08_16-49-03.mp4'))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Storage.overrideQuotaForOrigin',{origin:new URL(url).origin,quotaSize:4*1024**2})
  const rolledBack = await page.evaluate(async () => {
    const api = await import('/src/projects/index.ts')
    const sha = 'ad'.repeat(20)
    const categories = ['plants','creatures','materials','cooking','furniture','appearance'].map((key,i) =>
      ({key,name:['植物','生物','杂物','菜肴','家具','服饰'][i]}))
    // 使用独立版本验证跨设备导入，包含只能人工收集的两类。
    const catalog = {sha,categories,items:categories.map(({key},i) => ({id:i+1,name:'样本'+i,
      category:key,subcategory:'测试类型',icon:'catalog/'+sha+'/icons/'+(i+1)+'.png'})),groupTotals:{}}
    const first = await api.createProject(catalog)
    const second = await api.createProject(catalog)
    const file = document.querySelector('input').files[0]
    const settings = {workers:1,high:.8,low:.5}
    const meta = {width:1152,height:648,duration:76.6}
    window.test = {api,catalog,first,second,file,settings,meta}
    try { await api.addAsset(first.id,file,'video',meta,settings,'OCR') }
    catch (reason) {
      const restored = await api.loadProject(first.id)
      return /空间不足/.test(reason.message) && !restored.assets.length && restored.summary.bytes.originals===0
    }
    return false
  })
  assert(rolledBack)
  await cdp.send('Storage.overrideQuotaForOrigin',{origin:new URL(url).origin,quotaSize:300*1024**2})
  const output = await page.evaluate(async () => {
    const {api,catalog,first,second,file,settings,meta} = window.test
    const check = (test,description) => { if (!test) throw new Error(description) }
    const rejects = async fn => { try {await fn(); return false} catch {return true} }
    check(/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(first.name),'默认名称与创建时间不符')
    await Promise.all([api.renameProject(first.id,'本周图鉴'),api.setCollected(first.id,5,true),api.setCollected(first.id,6,true)])
    check(await rejects(() => api.setCollected(first.id,999,true)),'接受了目录以外的 ID')
    const screen = new OffscreenCanvas(4,4)
    screen.getContext('2d').fillRect(0,0,4,4)
    const shot = new File([await screen.convertToBlob({type:'image/png'})],'补录.png',{type:'image/png'})
    const movie = await api.addAsset(first.id,file,'video',meta,settings,'OCR')
    const image = await api.addAsset(first.id,shot,'image',{width:4,height:4,duration:0},settings,'OCR')
    check(/^[0-9a-f]{64}$/.test(image.sha256),'没有原件校验值')
    const claim = await Promise.allSettled(['attemptA','attemptB'].map(lease => api.saveAssetProgress(
      first.id,movie.id,'running',0,[],undefined,true,lease)))
    const accepted = claim.flatMap((r,i) => r.status==='fulfilled'?[i]:[])
    check(accepted.length===1,'队列跨页重复领取')
    const lease = ['attemptA','attemptB'][accepted[0]]
    const line = {text:'样本0',normalized:'样本0',confidence:.99,detectionConfidence:.9,match:'exact',distance:0,
      candidateIds:[1],ignoredReason:null,alsoGroupTitle:false,polygon:[[0,0],[1,0],[1,1],[0,1]],icon:{
        xyxy:[0,0,1,1],status:'colored',reason:null,coverage:1,saturatedFraction:.8,backgroundFraction:0,
        spacing:2,spacingSource:'row',labelHeight:1}}
    const one = {index:0,timestampUs:0,lines:[line]}
    await api.saveAssetProgress(first.id,movie.id,'running',5,[one],undefined,false,lease)
    const firstResult = await api.loadProject(first.id)
    check(firstResult.summary.collectedCount===3,'自动结果未与手动家具、服饰汇总')
    await Promise.all([api.setCollected(first.id,1,false),api.saveAssetProgress(first.id,movie.id,'stopped',10,
      [one,{...one,index:1,timestampUs:40000}],undefined,false,lease)])
    await api.saveAssetProgress(first.id,image.id,'finished',6,[one])
    const all = await api.loadProject(first.id)
    check(all.summary.name==='本周图鉴' && all.summary.assetCount===2 && all.summary.collectedCount===2,'并发操作覆盖其他修改')
    check(all.assets.find(a => a.id===movie.id).frames.length===2 && all.assets.find(a=>a.id===image.id).frames[0].index===0,'来源索引或帧幂等错误')
    check(all.overrides[1]===false && all.summary.collectedCount===2,'新素材覆盖了人工取消')
    check((await api.loadProject(second.id)).summary.collectedCount===0,'项目间污染')
    const bytes = all.summary.bytes
    check(bytes.originals===file.size+shot.size && bytes.total===bytes.originals+bytes.evidence+bytes.metadata+bytes.automatic+bytes.manual,'项目空间错误')
    const collected = JSON.parse(await (await api.exportCollected(first.id)).text())
    check(collected.version === 1 && collected.items.map(item => item.id).join(',') === '5,6' &&
      collected.items.every(item => item.name && item.category && item.subcategory), '项目收集清单未应用人工决定')
    const fallback = JSON.parse(await (await api.exportProject(first.id,[{...all.assets.find(a=>a.id===movie.id),
      status:'error',error:'配额不足',frames:[one,{...one,index:1},{...one,index:2}]}])).text())
    check(fallback.assets.find(a=>a.id===movie.id).frames.length===3 &&
      (await api.loadProject(first.id)).assets.find(a=>a.id===movie.id).frames.length===2,'内存证据备份不完整或修改了已保存数据')
    const blob = await api.exportProject(first.id)
    const document = JSON.parse(await blob.text())
    check(blob.size<file.size && document.assets.every(a => !('original' in a)),'备份意外包含原件')
    const imported = await api.importProject(blob)
    check(imported.id!==first.id && imported.collectedCount===2 && imported.bytes.originals===0,'导入项目统计错误')
    const copy = await api.loadProject(imported.id)
    check(copy.assets.length===2 && copy.assets.every(a => !a.original) && copy.catalog.sha===catalog.sha,'备份未完整还原')
    check(await rejects(() => api.relinkAsset(imported.id,image.id,new File([new Uint8Array(shot.size)],shot.name))),'接受了等长的错误原件')
    check((await api.relinkAsset(imported.id,image.id,shot)).bytes.originals===shot.size,'重新关联时未统计原件')
    check(await rejects(() => api.importProject(new Blob([JSON.stringify({...document,project:{...document.project,overrides:{'5000':true}}})]))),'导入了损坏的人工记录')
    // 用独立导入的项目验证四种清理互不覆盖，包括备份后再次打开。
    let summary = await api.getProjectSummary(imported.id)
    summary = await api.cleanProjectData(imported.id, {kind:'original',assetId:image.id},summary.revision)
    check(!summary.bytes.originals && summary.bytes.evidence && summary.bytes.automatic && summary.bytes.manual,'原件清理影响其他数据')
    summary = await api.cleanProjectData(imported.id,{kind:'manual'},summary.revision)
    check(summary.collectedCount===1 && !summary.bytes.manual,'清除人工决定后未恢复自动结果')
    const beforeEvidence = await api.exportProject(imported.id)
    summary = await api.cleanProjectData(imported.id,{kind:'evidence'},summary.revision)
    check(!summary.bytes.evidence && summary.bytes.automatic && summary.collectedCount===1,'证据清理影响收集结果')
    check((await api.loadProject(imported.id)).assets.every(a=>!a.frames.length && a.evidenceCleared),'证据未清除')
    check(await rejects(()=>api.saveAssetProgress(imported.id,movie.id,'stopped',10,[one])), '迟到回包恢复了已清理的证据')
    const kept = await api.importProject(await api.exportProject(imported.id))
    check(kept.collectedCount===1 && !kept.bytes.evidence,'清理证据后的备份恢复失败')
    await api.deleteProject(kept.id)
    const independent = await api.importProject(beforeEvidence)
    const cleared = await api.cleanProjectData(independent.id,{kind:'automatic'},independent.revision)
    check(!cleared.bytes.automatic && cleared.bytes.evidence && !cleared.collectedCount,'旧证据恢复了已清空的自动结果')
    const restored = await api.importProject(await api.exportProject(independent.id))
    check(!restored.collectedCount && restored.bytes.evidence,'导入时旧证据重新产生结果')
    check(await rejects(()=>api.cleanProjectData(independent.id,{kind:'evidence'},independent.revision)),'沿用了过期确认')
    await api.deleteProject(independent.id)
    await api.deleteProject(restored.id)
    await api.resetAsset(first.id,movie.id)
    check(await rejects(() => api.saveAssetProgress(first.id,movie.id,'finished',10,[one],undefined,false,lease)),'上一轮的迟到回包写入了重试任务')
    check(await rejects(() => api.saveAssetProgress(first.id,movie.id,'finished',10,[{...one,index:2}])),'接受了漏帧的完成状态')
    const reset = await api.loadProject(first.id)
    check(reset.assets.find(a=>a.id===movie.id).frames.length===0 && reset.summary.collectedCount===2 &&
      reset.assets.find(a=>a.id===image.id).frames.length===1,'无效增量写入未回滚或影响其他素材')
    check((await api.listProjects()).length===3,'失败导入产生了残留项目')
    await api.deleteProject(first.id)
    check((await api.listProjects()).length===2 && (await api.loadProject(imported.id)).catalog.sha===catalog.sha,'删除影响其他项目的共享快照')
    check(await rejects(() => api.renameProject(first.id,'迟到')),'已删除项目被重新创建')
    await api.deleteProject(second.id)
    await api.deleteProject(imported.id)
    check((await api.listProjects()).length===0 && (await api.storageUsage()).catalogs===0,'删除所有项目后仍有孤立图鉴')
    return {sources:all.summary.assetCount,frames:all.assets.map(a => a.frames.length),collected:all.summary.collectedCount,
      originals:bytes.originals,backup:blob.size}
  })
  console.log('项目改名、配额回滚、跨页领取、人工决定和证据、素材隔离、项目空间、备份和关联回归通过',output)
} finally { await browser?.close(); await server.close() }
