/** 用真实三帧菜肴录屏验证任务收尾和图标取色。 */
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect } from 'vitest'
import { test, serve } from '../browser-fixtures.ts'
import { assertRecovery, runCase } from '../recovery-case.ts'
import { recordingPath } from '../recording.ts'

test('真实 OCR 在任务结束前返回彩色与灰色菜肴证据', async ({ browser, folder }) => {
  const clip = join(folder, 'three.mp4')
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v',
    'error',
    '-ss',
    '62.33',
    '-i',
    recordingPath,
    '-an',
    '-frames:v',
    '3',
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '14',
    clip,
  ])
  const server = await serve()
  const result = await runCase(browser, server, clip, 'real')
  assertRecovery(result, 'real', 'finished', 3)
  expect(
    result.lines.some((line) => line.candidateIds.includes(2010028) && line.icon?.status === 'colored'),
  ).toBe(true)
  expect(
    result.lines.some(
      (line) => line.candidateIds.includes(2010031) && line.icon?.status === 'low_saturation',
    ),
  ).toBe(true)
})
