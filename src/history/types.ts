/** 历史任务、可移植备份和历史列表使用的数据结构。 */
import type { Catalog } from '../catalog'
import type { FrameEvidence } from '../recognition/types'
import type { Edits } from '../tasks/results'
import type { TaskSettings, Thresholds } from '../tasks/settings'

/** 与历史证据定位相关的视频元信息。 */
export interface VideoMeta {
  /** 原录屏名称。 */
  name: string
  /** 原文件字节数。 */
  size: number
  /** 浏览器提供的媒体类型。 */
  type: string
  /** 视频显示宽度。 */
  width: number
  /** 视频显示高度。 */
  height: number
  /** 时长，单位秒。 */
  duration: number
  /** 已保存原片的 SHA-256，在迁移后核对重新关联的文件。 */
  sha256?: string
}

/** 一个历史任务的完整业务状态，原始视频单独保存。 */
export interface HistoryTask {
  /** 本设备内的唯一 ID。 */
  id: string
  /** 任务开始时间，Unix 毫秒。 */
  createdAt: number
  /** 完成、手动停止或异常终止。 */
  status: 'finished' | 'stopped' | 'error'
  /** 执行耗时，毫秒。 */
  elapsedMs: number
  /** 任务图鉴版本。 */
  catalogSha: string
  /** 模型版本。 */
  modelVersion: string
  /** 证据视频元信息。 */
  videoMeta: VideoMeta
  /** 启动识别时的不可变参数。 */
  settings: TaskSettings
  /** 用户当前使用的分类阈值。 */
  thresholds: Thresholds
  /** 手动修正记录。 */
  edits: Edits
  /** 所有已完成帧的原始证据。 */
  frames: FrameEvidence[]
}

/** 用户可理解的逻辑数据大小，单位字节。 */
export interface TaskBytes {
  /** 关联的原视频。 */
  video: number
  /** 逐帧证据 UTF-8 JSON。 */
  evidence: number
  /** 当前修改和阈值。 */
  edits: number
  /** 任务元信息。 */
  metadata: number
  /** 任务合计。 */
  total: number
}

/** 无需读取逐帧记录即可展示的历史摘要。 */
export interface TaskSummary extends Omit<HistoryTask, 'edits' | 'thresholds' | 'frames'> {
  /** 目前已保存的最终点亮数。 */
  litCount: number
  /** 已完成识别的帧数。 */
  frameCount: number
  /** 用于并发编辑的版本号。 */
  revision: number
  /** 用户数据的估算大小。 */
  bytes: TaskBytes
}

/** 历史页面恢复所得快照。 */
export interface LoadedTask {
  /** 完整业务任务。 */
  task: HistoryTask
  /** 独立存储的视频，导入后的备份可能没有。 */
  video?: Blob
  /** 当时使用的图鉴版本。 */
  catalog: Catalog
  /** 已保存状态摘要。 */
  summary: TaskSummary
}

/** 设备共享资源和浏览器估算的存储空间。 */
export interface StorageUsage {
  /** 所有本地模型资源大小。 */
  models: number
  /** 本地图鉴快照大小。 */
  catalogs: number
  /** 浏览器估算的本源已用量。 */
  usage?: number
  /** 浏览器估算的本源配额。 */
  quota?: number
}

/** 发送给一次性数据 Worker 的操作。 */
export type DataRequest =
  | { op: 'save'; task: HistoryTask; video?: Blob }
  | { op: 'load' | 'delete'; id: string }
  | { op: 'list' | 'usage' }
  | { op: 'edit'; id: string; edits: Edits; thresholds: Thresholds; revision?: number }
  | { op: 'import'; file: Blob }
  | { op: 'export'; task: HistoryTask; catalog?: Catalog }
  | { op: 'exportSaved'; id: string; edits: Edits; thresholds: Thresholds }
  | { op: 'relink'; id: string; file: File; revision?: number }
