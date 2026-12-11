/** 在一个 Worker 中复用 PP-OCRv5 会话，输出可独立复核的完整单帧证据。 */

import type { Mat } from '@techstark/opencv-js'
import cvReady from '@techstark/opencv-js'
import type { Catalog } from '../catalog'
import { type OcrSessions, Tensor } from '../runtime'
import type { DecodedFrame } from '../video'
import { attachColors, roundEven } from './color'
import { createMatcher } from './matching'
import type { FrameEvidence, OcrLine, Point } from './types'
import { type Box, type Cv, cropText, findBoxes, MatScope } from './vision'

const widths = [320, 480, 640, 960, 1280, 1920, 2560, 3200]
const means = [0.485, 0.456, 0.406],
  std = [0.229, 0.224, 0.225]
const detLookup = means.map((mean, c) =>
  Float32Array.from({ length: 256 }, (_, i) => (i / 255 - mean) / std[c]),
)
const recLookup = Float32Array.from({ length: 256 }, (_, i) => i * (2 / 255) - 1)

/** 生成检测张量并将输出还原为原图文字框。
 * @param {Cv} cv OpenCV 算子。
 * @param {OcrSessions} sessions 当前 Worker 的模型会话。
 * @param {Mat} source 原始 BGR 帧。
 * @returns {Promise<Box[]>} 排序且已外扩的原图四边形。
 */
async function detect(cv: Cv, sessions: OcrSessions, source: Mat): Promise<Box[]> {
  const r = Math.min(1, 1920 / Math.max(source.cols, source.rows))
  const w = Math.max(1, roundEven(source.cols * r)),
    h = Math.max(1, roundEven(source.rows * r))
  const pw = Math.ceil(w / 32) * 32,
    ph = Math.ceil(h / 32) * 32
  const scope = new MatScope()
  try {
    let scaled = source
    if (r < 1) {
      scaled = scope.keep(new cv.Mat())
      cv.resize(source, scaled, new cv.Size(w, h), 0, 0, cv.INTER_AREA)
    }
    const data = scaled.data,
      area = pw * ph,
      values = new Float32Array(area * 3)
    for (let y = 0; y < ph; y++) {
      const row = 3 * w * Math.min(y, h - 1)
      for (let x = 0; x < pw; x++) {
        const raw = row + 3 * Math.min(x, w - 1),
          i = y * pw + x
        values[i] = detLookup[0][data[raw]]
        values[area + i] = detLookup[1][data[raw + 1]]
        values[area * 2 + i] = detLookup[2][data[raw + 2]]
      }
    }
    const session = sessions.detection
    const input = new Tensor('float32', values, [1, 3, ph, pw])
    try {
      const outputs = await session.run({ [session.inputNames[0]]: input })
      try {
        const output = outputs[session.outputNames[0]]
        return findBoxes(cv, output.data as Float32Array, output.dims[3], w, h, source.cols, source.rows)
      } finally {
        for (const value of Object.values(outputs)) value.dispose()
      }
    } finally {
      input.dispose()
    }
  } finally {
    scope.close()
  }
}

/** 从一批裁图的时间步预测中执行 CTC 折叠和置信度求均值。
 * @param {Float32Array} data 原始时序概率。
 * @param {number} sample 当前批次内的位置。
 * @param {number} steps 模型输出时间步数。
 * @param {string[]} dictionary 含空白和半角空格的字符表。
 * @returns {{text:string,confidence:number}} 未规范化的文字与识别置信度。
 */
function decodeCtc(
  data: Float32Array,
  sample: number,
  steps: number,
  dictionary: string[],
): Pick<OcrLine, 'text' | 'confidence'> {
  let previous = -1,
    sum = 0,
    count = 0,
    text = ''
  for (let t = 0; t < steps; t++) {
    const start = (sample * steps + t) * dictionary.length
    let winner = 0,
      maximum = data[start]
    for (let c = 1; c < dictionary.length; c++) {
      if (data[start + c] > maximum) {
        maximum = data[start + c]
        winner = c
      }
    }
    if (winner && winner !== previous) {
      text += dictionary[winner]
      sum += maximum
      count++
    }
    previous = winner
  }
  return { text, confidence: count ? +(sum / count).toFixed(6) : 0 }
}

/** 对原始帧透视裁图后按宽高比排序、分桶并批量识别。
 * @param {Cv} cv OpenCV 算子。
 * @param {OcrSessions} sessions 当前 Worker 的两套模型会话。
 * @param {Mat} source 原始图像。
 * @param {Box[]} boxes 检测框。
 * @returns {Promise<OcrLine[]>} 按检测顺序排列的原始文字行。
 */
async function readText(cv: Cv, sessions: OcrSessions, source: Mat, boxes: Box[]): Promise<OcrLine[]> {
  const scope = new MatScope()
  try {
    const lines = boxes.map((box) => ({
      detectionConfidence: box.detectionConfidence,
      text: '',
      confidence: 0,
      polygon: box.polygon.map(([x, y]): Point => [+x.toFixed(2), +y.toFixed(2)]),
    }))
    const crops = boxes
      .flatMap((box, index) => {
        const mat = cropText(cv, source, box.polygon, scope)
        return mat ? [{ mat, index, ratio: mat.cols / mat.rows }] : []
      })
      .sort((a, b) => a.ratio - b.ratio)
    const resized = scope.keep(new cv.Mat())
    for (let start = 0; start < crops.length; start += 8) {
      const batch = crops.slice(start, start + 8)
      const targetWidth = Math.floor(48 * batch[batch.length - 1].ratio)
      const width = widths.find((w) => w >= targetWidth) ?? widths[widths.length - 1]
      const area = width * 48
      // 固定批维并保留归一化后的零填充。
      const values = new Float32Array(8 * 3 * area)
      for (let i = 0; i < batch.length; i++) {
        const crop = batch[i]
        const w = Math.max(1, Math.min(width, Math.ceil(48 * crop.ratio)))
        cv.resize(crop.mat, resized, new cv.Size(w, 48), 0, 0, cv.INTER_LINEAR)
        const data = resized.data
        for (let y = 0; y < 48; y++) {
          for (let x = 0; x < w; x++) {
            const pixel = (y * w + x) * 3,
              j = i * 3 * area + y * width + x
            values[j] = recLookup[data[pixel]]
            values[j + area] = recLookup[data[pixel + 1]]
            values[j + area * 2] = recLookup[data[pixel + 2]]
          }
        }
      }
      const session = sessions.recognition,
        input = new Tensor('float32', values, [8, 3, 48, width])
      try {
        const outputs = await session.run({ [session.inputNames[0]]: input })
        try {
          const output = outputs[session.outputNames[0]]
          const [, steps, chars] = output.dims
          if (chars !== sessions.dictionary.length) throw new Error('模型字符通道数与字典不符')
          for (const [i, crop] of batch.entries()) {
            Object.assign(
              lines[crop.index],
              decodeCtc(output.data as Float32Array, i, steps, sessions.dictionary),
            )
          }
        } finally {
          for (const value of Object.values(outputs)) value.dispose()
        }
      } finally {
        input.dispose()
      }
    }
    return lines
  } finally {
    scope.close()
  }
}

/** 准备图像算子、画布与词库，供 Worker 在任务期间复用。
 * @param {OcrSessions} sessions 已初始化的 PP-OCRv5 会话，由调用者负责释放。
 * @param {Catalog} catalog 任务使用的 Wiki 快照。
 * @returns {Promise<(frame: DecodedFrame) => Promise<FrameEvidence>>} 顺序处理帧的识别函数。
 */
export async function createFrameRecognizer(
  sessions: OcrSessions,
  catalog: Catalog,
): Promise<(frame: DecodedFrame) => Promise<FrameEvidence>> {
  const cv = await cvReady
  const match = createMatcher(catalog)
  const canvas = new OffscreenCanvas(1, 1)
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('浏览器无法在 Worker 中读取原始视频画面')
  /** 处理整帧，保留每一行及颜色证据，视频帧句柄仍由调用者持有。
   * @param {DecodedFrame} source 带编号和微秒时间戳的视频帧。
   * @returns {Promise<FrameEvidence>} 当前帧的全部证据。
   */
  return async function recognize(source: DecodedFrame): Promise<FrameEvidence> {
    const { displayWidth: width, displayHeight: height } = source.frame
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    context.drawImage(source.frame, 0, 0, width, height)
    const image = context.getImageData(0, 0, width, height)
    const scope = new MatScope()
    try {
      const rgba = scope.keep(cv.matFromImageData(image))
      const bgr = scope.keep(new cv.Mat())
      cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR)
      const boxes = await detect(cv, sessions, bgr)
      const lines = match(await readText(cv, sessions, bgr, boxes))
      if (lines.some((line) => line.candidateIds.length > 0)) {
        const hsv = scope.keep(new cv.Mat())
        cv.cvtColor(bgr, hsv, cv.COLOR_BGR2HSV)
        attachColors(lines, hsv.data, width, height)
      }
      return { index: source.index, timestampUs: source.timestampUs, lines }
    } finally {
      scope.close()
    }
  }
}
