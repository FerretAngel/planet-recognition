/** 通过本地文件解封装和 WebCodecs 逐帧解码，并按证据时间戳回看。 */
import { ALL_FORMATS, BlobSource, Input, type VideoSample, VideoSampleSink } from 'mediabunny'

/** 单个视频轨道及其解码上下文，由调用方在结束时释放 input。 */
export interface OpenedVideo {
  /** 可调用 dispose() 终止读取并清理缓冲。 */
  input: Input
  /** 依据原始显示时间产生解码帧。 */
  sink: VideoSampleSink
  /** 显示宽度，单位像素。 */
  width: number
  /** 显示高度，单位像素。 */
  height: number
  /** 轨道时长，单位秒。 */
  duration: number
}

/** 可转移给识别 Worker 的带时间戳视频帧。 */
export interface DecodedFrame {
  /** 从零开始的显示顺序。 */
  index: number
  /** 源帧显示时间戳，单位微秒。 */
  timestampUs: number
  /** 由消费方负责 close() 的像素资源。 */
  frame: VideoFrame
}

/**
 * 打开浏览器本地文件并检查容器、轨道和解码支持。
 * @param {Blob} file 用户选择的原视频。
 * @param {AbortSignal} signal 可选的任务中止信号，终止尚未完成的文件读取。
 * @returns {Promise<OpenedVideo>} 轨道信息和解码上下文。
 */
export async function openVideo(file: Blob, signal?: AbortSignal): Promise<OpenedVideo> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) })
  /** 中止正在进行的媒体读取。
   * @returns {void} 释放解封装资源。
   */
  const dispose = () => input.dispose()
  signal?.addEventListener('abort', dispose, { once: true })
  try {
    if (signal?.aborted) throw new Error('录屏读取已中止')
    const track = await input.getPrimaryVideoTrack()
    if (!track || !(await track.canDecode())) throw new Error('未找到该浏览器可解码的视频轨道')
    const [width, height, duration] = await Promise.all([
      track.getDisplayWidth(),
      track.getDisplayHeight(),
      track.computeDuration(),
    ])
    return { input, sink: new VideoSampleSink(track), width, height, duration }
  } catch (error) {
    input.dispose()
    throw new Error(`无法逐帧读取该录屏，请选择受支持的视频格式。\n${String(error)}`)
  } finally {
    signal?.removeEventListener('abort', dispose)
  }
}

/**
 * 按显示顺序迭代所有解码帧，消费方控制读取速度并负责释放 frame。
 * @param {OpenedVideo} video 已打开的视频资源。
 * @returns {AsyncGenerator<DecodedFrame>} 连续编号、带源时间戳的逐帧迭代器。
 */
export async function* readFrames(video: OpenedVideo): AsyncGenerator<DecodedFrame> {
  let index = 0
  for await (const sample of video.sink.samples()) {
    try {
      yield { index: index++, timestampUs: sample.microsecondTimestamp, frame: sample.toVideoFrame() }
    } finally {
      sample.close()
    }
  }
}

/** 在一微秒的取整范围内按显示时间查找已识别的原帧。
 * @param {OpenedVideo} video 已打开的视频。
 * @param {number} timestampUs 顺序解码时保存的整数微秒时间戳。
 * @returns {Promise<VideoSample>} 时间戳完全匹配的帧，由调用者 close()。
 */
export async function findEvidenceSample(video: OpenedVideo, timestampUs: number): Promise<VideoSample> {
  if (!Number.isSafeInteger(timestampUs)) throw new Error('证据时间戳无效')
  // MediaBunny 对秒值乘 1e6 后截断，原始帧起点可能落在两个整数微秒之间。
  for await (const sample of video.sink.samples((timestampUs - 1) / 1e6, (timestampUs + 1) / 1e6)) {
    if (sample.microsecondTimestamp === timestampUs) return sample
    sample.close()
  }
  throw new Error('证据时间戳与原视频不匹配')
}

/**
 * 按识别时保留的微秒时间戳从原始视频获取证据画面。
 * @param {Blob} file 关联的原视频。
 * @param {number} timestampUs 逐帧解码时取得的时间戳。
 * @param {AbortSignal} [signal] 切换结果或关闭时停止视频读取。
 * @returns {Promise<ImageBitmap>} 可绘制并由调用方释放的截图。
 */
export async function getEvidenceFrame(
  file: Blob,
  timestampUs: number,
  signal?: AbortSignal,
): Promise<ImageBitmap> {
  const video = await openVideo(file, signal)
  const stop = () => video.input.dispose()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    if (signal?.aborted) throw new Error('已切换识别结果')
    const sample = await findEvidenceSample(video, timestampUs)
    try {
      const frame = sample.toVideoFrame()
      try {
        return await createImageBitmap(frame)
      } finally {
        frame.close()
      }
    } finally {
      sample.close()
    }
  } finally {
    signal?.removeEventListener('abort', stop)
    video.input.dispose()
  }
}

/** 将浏览器可解码的截图按显示方向转换成一帧，可与视频共用调度、预览和推理路径。
 * @param {Blob} file 截图原件。
 * @returns {AsyncGenerator<DecodedFrame>} 一帧索引为零且由接收者拥有的像素。
 */
export async function* readImageFrame(file: Blob): AsyncGenerator<DecodedFrame> {
  const image = await createImageBitmap(file)
  try {
    yield { frame: new VideoFrame(image, { timestamp: 0 }), index: 0, timestampUs: 0 }
  } finally {
    image.close()
  }
}
