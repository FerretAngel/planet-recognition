/** 从独立目录读取全部 OCR 证据，重放原片取色，核对直接推理输出并防止覆盖原始验收结果。 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { assert } from 'vitest'
import type { FrameEvidence } from '../../src/recognition/types'
import { localUrl, serve, test } from '../browser-fixtures.ts'
import { expectedPath, type RecordingExpectation, recordingPath } from '../recording.ts'
import { type EvidenceManifest, recognitionVersions } from './task-versions.ts'

test('重放全部取色并与直接推理的参考帧比较', async ({ browser }) => {
  const {
    EVIDENCE_DIR: originalDirectory,
    REPLAY_DIR: destinationDirectory,
    REFERENCE_FRAMES: referencePath,
  } = process.env
  if (!originalDirectory || !destinationDirectory || !referencePath) {
    throw new Error('需要 EVIDENCE_DIR、REPLAY_DIR 和 REFERENCE_FRAMES')
  }
  const source = resolve(originalDirectory)
  const destination = resolve(destinationDirectory)
  const manifest: EvidenceManifest = JSON.parse(readFileSync(resolve(source, 'manifest.json'), 'utf8'))
  const fixture: RecordingExpectation = JSON.parse(readFileSync(expectedPath, 'utf8'))
  const { recognitionHash, ocrHash } = recognitionVersions()
  assert.strictEqual(manifest.ocrHash, ocrHash, 'OCR、视频解码或命名匹配版本不一致，须对原片重新推理')
  assert.strictEqual(manifest.sha256, createHash('sha256').update(readFileSync(recordingPath)).digest('hex'))
  assert.strictEqual(manifest.sha256, fixture.sha256)
  assert.strictEqual(manifest.timestamps.length, 1838)
  const reference = new Map(
    (JSON.parse(readFileSync(referencePath, 'utf8')) as FrameEvidence[]).map((frame) => [frame.index, frame]),
  )
  for (const index of [84, 493, 697, 1496]) {
    assert.ok(reference.has(index), `独立推理输出缺少回归帧 ${index}`)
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
  function framePath(root: string, index: number) {
    return resolve(root, 'frames', `${String(index).padStart(6, '0')}.json`)
  }

  /** 剥离逐帧颜色字段，其他字段共同参与 SHA-256 核对。
   * @param {object} frame 原始帧证据或重新取色记录。
   * @returns {object} 文字、框、候选以及时间定位信息。
   */
  function withoutColor(frame: FrameEvidence) {
    return { ...frame, lines: frame.lines.map(({ icon, ...other }) => other) }
  }

  const server = await serve()
  const page = await browser.newPage()
  await page.route('**/color-replay', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<input type="file">' }),
  )
  await page.goto(new URL('color-replay', localUrl(server)).href)
  await page.locator('input').setInputFiles(recordingPath)
  await page.exposeFunction('readOriginalBatch', (start: number, count: number) => {
    const frames = []
    for (let i = start; i < Math.min(start + count, manifest.timestamps.length); i++) {
      const frame: FrameEvidence = JSON.parse(readFileSync(framePath(source, i), 'utf8'))
      const ocr = withoutColor(frame)
      inputHash.update(`${JSON.stringify(ocr)}\n`)
      // 匹配逻辑为每行初始化 icon:null；旧识别结论不进入重新取色过程。
      frames.push({ ...ocr, lines: ocr.lines.map((line) => ({ ...line, icon: null })) })
    }
    return frames
  })
  await page.exposeFunction('writeReplayedBatch', (batch: FrameEvidence[]) => {
    for (const frame of batch) {
      assert.strictEqual(frame.index, written)
      assert.strictEqual(frame.timestampUs, manifest.timestamps[written])
      const original: FrameEvidence = JSON.parse(readFileSync(framePath(source, written), 'utf8'))
      const ocr = withoutColor(frame)
      assert.deepEqual(ocr, withoutColor(original), '原文字、框或候选在重放中变化')
      outputHash.update(`${JSON.stringify(ocr)}\n`)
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
    const { replayColors } = await import('/tests/evidence/replay-frame-colors.ts')
    const file = document.querySelector<HTMLInputElement>('input')?.files?.[0]
    if (!file) throw new Error('文件输入框缺少测试素材')
    return replayColors(file, timestamps)
  }, manifest.timestamps)
  assert.strictEqual(completed, manifest.timestamps.length)
  assert.strictEqual(written, completed)
  const ocrEvidenceSha256 = outputHash.digest('hex')
  assert.strictEqual(ocrEvidenceSha256, inputHash.digest('hex'))
  const metadata = {
    ...manifest,
    recognitionHash,
    ocrHash,
    sourceRecognitionHash: manifest.recognitionHash,
    ocrEvidenceSha256,
  }
  writeFileSync(resolve(destination, 'manifest.json'), JSON.stringify(metadata), { flag: 'wx' })
  console.log({ completed, lineCount, changedFrames, ocrEvidenceSha256, recognitionHash })
})
