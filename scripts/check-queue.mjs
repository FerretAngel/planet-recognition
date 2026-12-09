/** 用真实页面、调度 Worker 和 IndexedDB 验证三份素材的手动入队与独立暂停。 */
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const folder = await mkdtemp(join(tmpdir(),'planet-queue-'))
const server = await preview({build:{outDir:'dist'},preview:{host:'127.0.0.1',port:0},logLevel:'error'})
let browser
try {
  const source = 'input/PixPin_2026-12-08_16-49-03.mp4'
  const videos = [join(folder,'A.mp4'),join(folder,'B.mp4')]
  await Promise.all(videos.map(path => copyFile(source,path)))
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH,args:['--disable-gpu']})
  const page = await browser.newPage()
  page.setDefaultTimeout(90_000)
  await page.addInitScript(() => {
    localStorage.setItem('planet:recognition:settings',JSON.stringify({workers:2,low:.5,high:.65}))
    window.seenFrames = {}
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args)
        this.addEventListener('message',({data}) => {
          if (data.type === 'project' && data.event.type === 'frame') {
            (window.seenFrames[data.event.assetId] ??= []).push(data.event.frame.index)
          }
        })
      }
    }
  })
  await page.goto(server.resolvedUrls.local[0])
  const input = page.getByLabel('选择视频或截图')
  const list = page.getByRole('list',{name:'项目素材'})
  const row = name => list.getByRole('listitem').filter({hasText:name})
  const button = name => page.getByRole('button',{name,exact:true})
  const a = row('A.mp4'), b = row('B.mp4'), c = row('C.png')
  await input.setInputFiles(videos)
  await b.getByText('准备就绪').waitFor()
  const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
  await input.setInputFiles({name:'C.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')})
  await c.getByText('准备就绪').waitFor()
  await page.reload()
  await a.getByText('准备就绪').waitFor()
  assert.equal(await list.getByText('准备就绪').count(),3)

  await a.getByRole('button',{name:'开始'}).click()
  await b.getByRole('button',{name:'开始'}).click()
  await b.getByText('排队中').waitFor()
  await a.getByText(/已处理 [1-9]\d*/).waitFor()
  await a.getByRole('button',{name:'暂停识别'}).click()
  await a.getByText('已暂停').waitFor()
  await b.getByText('识别中',{exact:true}).waitFor()
  await c.getByText('准备就绪').waitFor()
  const checkpoint = await a.getByText(/已处理 [1-9]\d*/).innerText()
  await a.getByRole('button',{name:'继续'}).click()
  await a.getByText('排队中').waitFor()
  assert.equal(await a.getByText(/已处理/).innerText(),checkpoint)

  // 单条停止必须确认，取消后队列和当前执行者都保持原状态。
  await a.getByRole('button',{name:'停止识别'}).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('素材：A.mp4').waitFor()
  await dialog.getByText('取消',{exact:true}).click()
  await a.getByText('排队中').waitFor()
  await b.getByText('识别中',{exact:true}).waitFor()
  // B 让出线程后，A 从此前的检查点继续。已返回的帧不会再次推理。
  await b.getByRole('button',{name:'暂停识别'}).click()
  await a.getByText('识别中',{exact:true}).waitFor()
  const earlier = Number(checkpoint.match(/已处理 (\d+)/)[1])
  await page.waitForFunction(count => {
    const row = [...document.querySelectorAll('[aria-label="项目素材"] li')].find(li => li.textContent.includes('A.mp4'))
    return Number(row?.textContent.match(/已处理 (\d+)/)?.[1]) > count
  },earlier)
  await b.getByRole('button',{name:'继续'}).click()
  await button('全部暂停').click()
  await a.getByText('已暂停').waitFor()
  await b.getByText('已暂停').waitFor()
  await c.getByText('准备就绪').waitFor()

  const lastCheckpoint = await a.getByText(/已处理/).innerText()
  assert(await page.evaluate(() => Object.values(window.seenFrames).every(indices => indices.length === new Set(indices).size)))
  await a.getByRole('button',{name:'停止识别'}).click()
  await dialog.getByRole('button',{name:'确认停止'}).click()
  await a.getByText('已停止').waitFor()
  await b.getByText('已暂停').waitFor()
  await button('全部开始').click()
  await b.getByText('识别中',{exact:true}).waitFor()
  await c.getByText('排队中').waitFor()
  await button('全部停止').click()
  await dialog.getByText('将停止本项目的 2 个任务。').waitFor()
  await dialog.getByText('取消',{exact:true}).click()
  await c.getByText('排队中').waitFor()
  await button('全部停止').click()
  await dialog.getByRole('button',{name:'确认停止'}).click()
  await b.getByText('已停止').waitFor()
  await c.getByText('已停止').waitFor()
  await page.reload()
  await b.getByText('已停止').waitFor()
  assert.equal(await list.getByText('已停止').count(),3)
  assert.equal(await a.getByText(/已处理/).innerText(),lastCheckpoint)
  assert(await button('全部开始').isDisabled())
  console.log('通过：手动入队、暂停交接、断点排到队尾、单条及批量控制、停止确认和刷新后的状态。')
} finally {
  await browser?.close()
  await new Promise(resolve => server.httpServer.close(resolve))
  await rm(folder,{recursive:true,force:true})
}
