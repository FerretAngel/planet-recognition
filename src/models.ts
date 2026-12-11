/** 下载并校验指定版本的 OCR 资源，在 IndexedDB 中原子保存整个模型包。 */
import { openDB } from 'idb'
import { parse } from 'yaml'
import manifest from './model-assets.json'

/** 可直接交给推理 Worker 的模型字节和解码字表。 */
export interface ModelResources {
  /** 两个模型和对应配置共用的版本。 */
  version: string
  /** 检测模型 ONNX 字节。 */
  detection: Uint8Array<ArrayBuffer>
  /** 识别模型 ONNX 字节。 */
  recognition: Uint8Array<ArrayBuffer>
  /** 检测配置的原始 YAML。 */
  detectionConfig: string
  /** 识别配置的原始 YAML，包含官方字典。 */
  recognitionConfig: string
  /** 与识别输出索引一致的字表，含 CTC 空白符和半角空格。 */
  dictionary: string[]
}

/** 模型加载或写入的当前进度。 */
export interface ResourceProgress {
  /** 当前阶段的中文说明。 */
  message: string
  /** 已经通过校验的文件数。 */
  completed: number
  /** 模型和配置总文件数。 */
  total: number
}

export const modelVersion = manifest.version

/**
 * 从同源静态目录读取并核对一个模型文件。
 * @param {string} version 目标模型的不可变版本目录。
 * @param {string} path 模型版本目录内的资源路径。
 * @param {string} expected 文档固定的 SHA-256。
 * @returns {Promise<Uint8Array<ArrayBuffer>>} 已校验的文件内容。
 */
async function fetchVerified(
  version: string,
  path: string,
  expected: string,
): Promise<Uint8Array<ArrayBuffer>> {
  // 校验后的模型由 IndexedDB 缓存，首次并行打开时避免重复争写浏览器 HTTP 缓存。
  const response = await fetch(`${import.meta.env.BASE_URL}models/${version}/${path}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(90_000),
  })
  if (!response.ok) throw new Error(`模型文件下载失败（${response.status}）：${path}`)
  const buffer = await response.arrayBuffer()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  if (hash !== expected) throw new Error(`模型校验失败，请重新下载：${path}`)
  return new Uint8Array(buffer)
}

/**
 * 复用当前版本的本地模型，缺失时校验四个文件并整体入库。
 * @param {(progress: ResourceProgress) => void} [onProgress] 当前资源步骤回调。
 * @param {typeof manifest} target 当前或待更新版本的模型清单。
 * @returns {Promise<ModelResources>} 同版本模型和字符字典。
 */
export async function loadModels(
  onProgress?: (progress: ResourceProgress) => void,
  target = manifest,
): Promise<ModelResources> {
  const database = await openDB('planet-ocr-resources', 1, {
    upgrade(db) {
      db.createObjectStore('models')
    },
  })
  try {
    const cached: ModelResources | undefined = await database.get('models', target.version)
    if (cached) {
      onProgress?.({ message: '已加载本地模型', completed: 4, total: 4 })
      return cached
    }

    // 逐文件报告进度，全部通过之后才写入可用版本。
    const files = new Map<string, Uint8Array<ArrayBuffer>>()
    for (const [kind, model] of Object.entries(target.models)) {
      for (const [name, hash] of Object.entries(model.files)) {
        const path = `${kind}/${name}`
        onProgress?.({ message: `加载模型文件 ${path}`, completed: files.size, total: 4 })
        files.set(path, await fetchVerified(target.version, path, hash))
      }
    }
    const detection = files.get('det/inference.onnx')
    const recognition = files.get('rec/inference.onnx')
    const detectionYaml = files.get('det/inference.yml')
    const recognitionYaml = files.get('rec/inference.yml')
    if (!detection || !recognition || !detectionYaml || !recognitionYaml)
      throw new Error('模型清单缺少检测或识别所需的文件')
    const decoder = new TextDecoder()
    const recognitionConfig = decoder.decode(recognitionYaml)
    const characters: unknown = parse(recognitionConfig).PostProcess.character_dict
    if (
      !Array.isArray(characters) ||
      characters.length !== 18383 ||
      characters.some((char) => typeof char !== 'string')
    ) {
      throw new Error('识别模型的字符字典无效，请重新准备官方发布包')
    }
    const resources: ModelResources = {
      version: target.version,
      detection,
      recognition,
      detectionConfig: decoder.decode(detectionYaml),
      recognitionConfig,
      dictionary: ['', ...characters, ' '],
    }
    await database.put('models', resources, target.version)
    onProgress?.({ message: '模型校验完成', completed: 4, total: 4 })
    return resources
  } finally {
    database.close()
  }
}
