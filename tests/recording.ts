/** 本地录屏验收共用的输入位置；期望值默认与视频同名并位于同一目录。 */
import { parse, resolve } from 'node:path'

export const recordingPath = resolve(process.env.RECORDING_PATH || 'input/PixPin_2026-12-08_16-49-03.mp4')
const { dir, name } = parse(recordingPath)
export const expectedPath = resolve(process.env.EXPECTED_PATH || resolve(dir, `${name}.expected.json`))

/** 人工标注的录屏摘要与分类计数，用于核对整段识别结果。 */
export interface RecordingExpectation {
  /** 原片的 SHA-256。 */
  sha256: string
  /** 每类首帧收集数及是否参与整段比较。 */
  categories: { name: string; lit: number; compareLitCount: boolean }[]
}
