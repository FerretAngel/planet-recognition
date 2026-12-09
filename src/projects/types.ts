/** 项目、视频或截图素材、本地空间及后台数据操作的接口。 */
import type { Catalog } from '../catalog'
import type { FrameEvidence } from '../recognition/types'
import type { TaskSettings } from '../tasks/settings'

/** 素材对应的输入类型。 */
export type AssetKind = 'video' | 'image'
/** 可独立恢复的素材识别状态。 */
export type AssetStatus = 'queued' | 'running' | 'finished' | 'stopped' | 'error'
/** 按图鉴 ID 记录明确人工决定，false 也覆盖以后新增的彩色证据。 */
export type CollectionOverrides = Record<string, boolean>

/** 素材解码后用于预览和定位的信息，图片的时长为零。 */
export interface AssetMeta {
  /** 显示宽度，单位像素。 */
  width: number
  /** 显示高度，单位像素。 */
  height: number
  /** 原始素材的秒数。 */
  duration: number
}

/** 素材无须载入原片或所有帧即可展示的信息。 */
export interface ProjectAsset extends AssetMeta {
  /** 在项目内唯一的素材标识。 */
  id: string
  /** 录屏或截图。 */
  kind: AssetKind
  /** 用户选择的文件名称。 */
  name: string
  /** 原始 MIME 类型。 */
  type: string
  /** 原始文件字节数。 */
  size: number
  /** 核验重新关联原片使用的哈希。 */
  sha256: string
  /** 素材加入项目的时间，Unix 毫秒。 */
  createdAt: number
  /** 素材的持久化队列状态。 */
  status: AssetStatus
  /** 实际识别耗时，毫秒。 */
  elapsedMs: number
  /** 已经存入数据库的独立帧数。 */
  frameCount: number
  /** 保留处理帧数，但用户已清空逐帧证据。 */
  evidenceCleared?: boolean
  /** 素材任务的识别设置快照。 */
  settings: TaskSettings
  /** 素材任务的模型版本。 */
  modelVersion: string
  /** 素材失败的具体原因。 */
  error?: string
}

/** 单项目的逻辑空间统计，共享词库和模型单独计量。 */
export interface ProjectBytes {
  /** 本项目已实际保存的视频及截图字节数。 */
  originals: number
  /** 本项目逐帧证据的 UTF-8 JSON 大小。 */
  evidence: number
  /** 项目与素材基本信息的 UTF-8 JSON 大小。 */
  metadata: number
  /** 各素材自动收集 ID 的逻辑字节。 */
  automatic: number
  /** 用户明确收集或取消的逻辑字节。 */
  manual: number
  /** 本项目各项逻辑占用之和。 */
  total: number
}

/** 项目列表使用的摘要。 */
export interface ProjectSummary {
  /** 位于本设备的项目 ID。 */
  id: string
  /** 用户可修改的项目名。 */
  name: string
  /** 创建时间，Unix 毫秒。 */
  createdAt: number
  /** 最近写入时间，Unix 毫秒。 */
  updatedAt: number
  /** 本项目固定使用的 Wiki 快照版本。 */
  catalogSha: string
  /** 项目包含的素材总数。 */
  assetCount: number
  /** 跨素材去重并应用人工决定后的收集数量。 */
  collectedCount: number
  /** 按类型分项计算的空间用量。 */
  bytes: ProjectBytes
  /** 递增版本，可用于识别客户端乱序返回的旧摘要。 */
  revision: number
}

/** 项目中的一份素材以及可按来源定位的全部证据。 */
export interface LoadedAsset extends ProjectAsset {
  /** 独立保存的自动收集结果；新素材或早期备份可由现有帧生成。 */
  automaticIds?: number[]
  /** 导入备份后可能需要重新关联原片。 */
  original?: Blob
  /** 按源帧号排序的全部已保存证据。 */
  frames: FrameEvidence[]
}

/** 一次一致性读取获得的完整项目。 */
export interface LoadedProject {
  /** 当前列表及空间摘要。 */
  summary: ProjectSummary
  /** 项目建立时固定的词库。 */
  catalog: Catalog
  /** 项目内独立的人工收集状态。 */
  overrides: CollectionOverrides
  /** 以加入顺序排列的素材。 */
  assets: LoadedAsset[]
}

/** 共享资源和浏览器估算的站点空间。 */
export interface StorageUsage {
  /** 已缓存 OCR 资源大小。 */
  models: number
  /** 共享图鉴快照大小。 */
  catalogs: number
  /** 浏览器估算的实际本源用量。 */
  usage?: number
  /** 浏览器估算的配额。 */
  quota?: number
}

/** 项目空间管理的一次清理目标。 */
export type CleanupTarget = { kind: 'original'; assetId: string } | { kind: 'evidence' | 'automatic' | 'manual' }

/** 页面与项目数据 Worker 之间的请求。 */
export type DataRequest =
  | { op: 'create'; catalog: Catalog }
  | { op: 'home'; catalogSha: string; lastId: string | null }
  | { op: 'list' | 'usage' }
  | { op: 'load' | 'summary' | 'delete' | 'collected'; id: string }
  | { op: 'cleanup'; id: string; target: CleanupTarget; revision: number }
  | { op: 'rename'; id: string; name: string }
  | { op: 'collect'; id: string; itemId: number; collected: boolean }
  | { op: 'add'; id: string; file: File; kind: AssetKind; meta: AssetMeta; settings: TaskSettings; modelVersion: string }
  | { op: 'progress'; id: string; assetId: string; status: AssetStatus; elapsedMs: number; frames: FrameEvidence[]; error?: string; claim: boolean; lease?: string }
  | { op: 'reset'; id: string; assetId: string }
  | { op: 'relink'; id: string; assetId: string; file: File }
  | { op: 'export'; id: string; localAssets?: LoadedAsset[] }
  | { op: 'import'; file: Blob }
