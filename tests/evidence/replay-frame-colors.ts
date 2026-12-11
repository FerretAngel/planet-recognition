/** 浏览器验收入口：按原片显示顺序解码，用原始 OCR 文字框调用产品的 HSV 图标判定。 */
import cvReady from '@techstark/opencv-js'
import { attachColors } from '../../src/recognition/color'
import type { FrameEvidence } from '../../src/recognition/types'
import { MatScope } from '../../src/recognition/vision'
import { openVideo, readFrames } from '../../src/video'

declare const window: Window & {
  readOriginalBatch(start: number, count: number): Promise<FrameEvidence[]>
  writeReplayedBatch(batch: FrameEvidence[]): Promise<void>
}

/** 在同一份原视频上重算颜色。按批次传输证据，每次只保留单张解码画面。
 * @param {File} file 用户提供的真实原片。
 * @param {number[]} timestamps 正式逐帧解码器采集的原片微秒时间戳。
 * @returns {Promise<number>} 重新取色的帧数。
 */
export async function replayColors(file: File, timestamps: number[]) {
  const cv = await cvReady
  const video = await openVideo(file)
  const canvas = new OffscreenCanvas(1, 1)
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('无法取得测试画布的 2D 上下文')
  let completed = 0
  let batch: FrameEvidence[] = []
  try {
    for await (const source of readFrames(video)) {
      const scope = new MatScope()
      try {
        if (source.index !== completed || source.timestampUs !== timestamps[completed]) {
          throw new Error(`重放解码帧号或微秒时间戳不一致：${source.index}`)
        }
        const offset = completed % 32
        if (offset === 0) batch = await window.readOriginalBatch(completed, 32)
        const evidence = batch[offset]
        if (evidence.index !== source.index || evidence.timestampUs !== source.timestampUs) {
          throw new Error(`OCR 记录属于其他帧：${evidence.index}`)
        }
        if (evidence.lines.some((line) => line.candidateIds.length)) {
          // 与 createFrameRecognizer 一致，使用原始 VideoFrame、OffscreenCanvas、BGR 和 HSV 转换。
          const { displayWidth: width, displayHeight: height } = source.frame
          if (canvas.width !== width) canvas.width = width
          if (canvas.height !== height) canvas.height = height
          context.drawImage(source.frame, 0, 0, width, height)
          const rgba = scope.keep(cv.matFromImageData(context.getImageData(0, 0, width, height)))
          const bgr = scope.keep(new cv.Mat())
          const hsv = scope.keep(new cv.Mat())
          cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR)
          cv.cvtColor(bgr, hsv, cv.COLOR_BGR2HSV)
          attachColors(evidence.lines, hsv.data, width, height)
        }
        completed++
        if (offset === batch.length - 1) await window.writeReplayedBatch(batch)
      } finally {
        scope.close()
        source.frame.close()
      }
    }
    return completed
  } finally {
    video.input.dispose()
  }
}
