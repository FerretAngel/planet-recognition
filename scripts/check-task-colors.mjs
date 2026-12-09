/** 从独立目录读取全部 OCR 证据，重放原片取色，核对直接推理输出并防止覆盖原始验收结果。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { recognitionVersions } from './task-versions.mjs'

const [originalDirectory, destinationDirectory, referencePath] = process.argv.slice(2)
if (!originalDirectory || !destinationDirectory || !referencePath) {
  throw new Error('用法：check-task-colors.mjs 原始证据目录 全新输出目录 当前版本回归帧直接推理JSON')
}
const source = resolve(originalDirectory)
const destination = resolve(destinationDirectory)
const manifest = JSON.parse(readFileSync(resolve(source, 'manifest.json')))
const fixture = JSON.parse(readFileSync('input/PixPin_2026-12-08_16-49-03.expected.json'))
const video = resolve('input', fixture.video)
const { recognitionHash, ocrHash } = recognitionVersions()
assert.equal(manifest.ocrHash, ocrHash, 'OCR、视频解码或命名匹配版本不一致，须对原片重新推理')
assert.equal(manifest.sha256, createHash('sha256').update(readFileSync(video)).digest('hex'))
assert.equal(manifest.sha256, fixture.sha256)
assert.equal(manifest.timestamps.length, 1838)
const reference = new Map(JSON.parse(readFileSync(referencePath)).map((frame) => [frame.index, frame]))
for (const index of [84, 493, 697, 1496]) {
  assert.ok(reference.has(index), '独立推理输出缺少回归帧 ' + index)
}
for (const index of reference.keys()) {
  assert.ok(Number.isInteger(index) && index >= 0 && index < manifest.timestamps.length)
}
mkdirSync(destination)
mkdirSync(resolve(destination, 'frames'))
const inputHash = createHash('sha256')
const outputHash = createHash('sha256')
let written = 0
let changedFrames = 0
let lineCount = 0

/** 生成有序文件名，以原视频帧号为唯一标识。
 * @param {string} root 检查目录。
 * @param {number} index 原片索引。
 * @returns {string} 原始或重放的帧证据路径。
 */
function framePath(root, index) {
  return resolve(root, 'frames', String(index).padStart(6, '0') + '.json')
}

/** 剥离逐帧颜色字段，其他字段共同参与 SHA-256 核对。
 * @param {object} frame 原始帧证据或重新取色记录。
 * @returns {object} 文字、框、候选以及时间定位信息。
 */
function withoutColor(frame) {
  return { ...frame, lines: frame.lines.map(({ icon, ...other }) => other) }
}

const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'warn' })
let browser
try {
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--disable-gpu'] })
  const page = await browser.newPage()
  await page.route('**/color-replay', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<input type="file">' }),
  )
  await page.goto(new URL('color-replay', server.resolvedUrls.local[0]).href)
  await page.locator('input').setInputFiles(video)
  await page.exposeFunction('readOriginalBatch', (start, count) => {
    const frames = []
    for (let i = start; i < Math.min(start + count, manifest.timestamps.length); i++) {
      const frame = JSON.parse(readFileSync(framePath(source, i)))
      const ocr = withoutColor(frame)
      inputHash.update(JSON.stringify(ocr) + '\n')
      // 匹配逻辑为每行初始化 icon:null；旧识别结论不进入重新取色过程。
      frames.push({ ...ocr, lines: ocr.lines.map((line) => ({ ...line, icon: null })) })
    }
    return frames
  })
  await page.exposeFunction('writeReplayedBatch', (batch) => {
    for (const frame of batch) {
      assert.equal(frame.index, written)
      assert.equal(frame.timestampUs, manifest.timestamps[written])
      const original = JSON.parse(readFileSync(framePath(source, written)))
      const ocr = withoutColor(frame)
      assert.deepEqual(ocr, withoutColor(original), '原文字、框或候选在重放中变化')
      outputHash.update(JSON.stringify(ocr) + '\n')
      if (reference.has(written)) assert.deepEqual(frame, reference.get(written), '与同帧真实推理结果不一致')
      const changed = frame.lines.some(
        (line, i) => JSON.stringify(line.icon) !== JSON.stringify(original.lines[i].icon),
      )
      if (changed) changedFrames++
      if (recognitionHash === manifest.recognitionHash)
        assert.deepEqual(frame, original, '相同颜色实现应逐行完全一致')
      writeFileSync(framePath(destination, written), JSON.stringify(frame), { flag: 'wx' })
      lineCount += frame.lines.length
      written++
    }
    if (written % 256 === 0) console.log('已重放校验', written, '/', manifest.timestamps.length)
  })
  const completed = await page.evaluate(async (timestamps) => {
    const { replayColors } = await import('/scripts/replay-frame-colors.mjs')
    return replayColors(document.querySelector('input').files[0], timestamps)
  }, manifest.timestamps)
  assert.equal(completed, manifest.timestamps.length)
  assert.equal(written, completed)
  const ocrEvidenceSha256 = outputHash.digest('hex')
  assert.equal(ocrEvidenceSha256, inputHash.digest('hex'))
  const metadata = {
    ...manifest,
    recognitionHash,
    ocrHash,
    sourceRecognitionHash: manifest.recognitionHash,
    ocrEvidenceSha256,
  }
  writeFileSync(resolve(destination, 'manifest.json'), JSON.stringify(metadata), { flag: 'wx' })
  console.log({ completed, lineCount, changedFrames, ocrEvidenceSha256, recognitionHash })
} finally {
  await browser?.close()
  await server.close()
}
