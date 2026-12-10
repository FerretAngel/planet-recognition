/** 记录整段验收使用的模型、词库、视频解码、OCR 与取色实现。 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'

/** 分段视频在原录屏中的位置。 */
export interface Segment {
  /** 本地片段文件名。 */
  filename: string
  /** 原片首帧索引。 */
  offset: number
  /** 当前分段的帧数。 */
  count: number
}

/** 分段验收与取色重放共用的原片、识别版本及时间戳。 */
export interface EvidenceManifest {
  /** 原始录屏内容摘要。 */
  sha256: string
  /** 完整识别实现摘要。 */
  recognitionHash: string
  /** 排除取色步骤的 OCR 实现摘要。 */
  ocrHash: string
  /** 原视频各帧的微秒时间戳。 */
  timestamps: number[]
  /** 可独立复核的无损分段。 */
  parts: Segment[]
}

/** 对源码、依赖及资源计算摘要，允许仅重放取色时复用同一 OCR 版本证据。
 * @returns {{recognitionHash:string,ocrHash:string}} 完整识别摘要及排除取色与类型声明后的 OCR 摘要。
 */
export function recognitionVersions() {
  const all = createHash('sha256')
  const ocr = createHash('sha256')
  const catalogSha = JSON.parse(readFileSync('public/catalog/current.json', 'utf8')).sha
  const sources = readdirSync('src/recognition')
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => 'src/recognition/' + name)
  for (const path of [
    'src/runtime.ts',
    'src/video.ts',
    'src/catalog.ts',
    'src/models.ts',
    'src/model-assets.json',
    'src/tasks/recognition.worker.ts',
    ...sources,
    'public/catalog/' + catalogSha + '/catalog.json',
  ]) {
    const bytes = readFileSync(path)
    all.update(path).update(bytes)
    if (path !== 'src/recognition/color.ts' && path !== 'src/recognition/types.ts')
      ocr.update(path).update(bytes)
  }
  for (const name of ['mediabunny', 'onnxruntime-web', '@techstark/opencv-js', 'clipper-lib']) {
    const version =
      name + '@' + JSON.parse(readFileSync('node_modules/' + name + '/package.json', 'utf8')).version
    all.update(version)
    ocr.update(version)
  }
  return { recognitionHash: all.digest('hex'), ocrHash: ocr.digest('hex') }
}
