/** 在独立 Worker 中执行项目、素材、收集状态及备份操作。 */

import type { Catalog } from '../catalog'
import type { FrameEvidence } from '../recognition/types'
import { dataRequest as request } from '../tasks/background'
import type { TaskSettings } from '../tasks/settings'
import type { ImportPreview } from './journal'
import type { ProjectProfile } from './profile'
import type {
  AssetKind,
  AssetMeta,
  AssetStatus,
  CleanupTarget,
  LoadedProject,
  ProjectAsset,
  ProjectSummary,
  StorageUsage,
} from './types'

export type {
  AssetKind,
  AssetMeta,
  AssetStatus,
  CleanupTarget,
  CollectionOverrides,
  LoadedAsset,
  LoadedProject,
  ProjectAsset,
  ProjectBytes,
  ProjectSummary,
  StorageUsage,
} from './types'

/** 根据本地创建时间默认命名新项目。
 * @param {Catalog} catalog 初始化时确认的图鉴版本。
 * @returns {Promise<ProjectSummary>} 可直接打开的空项目。
 */
export function createProject(catalog: Catalog): Promise<ProjectSummary> {
  return request({ op: 'create', catalog })
}

const lastProjectKey = 'planet:projects:last-opened'

/** 从首页进入最近访问的项目，首次使用时由项目库原子创建。
 * @param {string} catalogSha 初始化校验过的图鉴版本。
 * @returns {Promise<string>} 可打开的项目标识。
 */
export function homeProjectId(catalogSha: string): Promise<string> {
  let lastId: string | null = null
  try {
    lastId = localStorage.getItem(lastProjectKey)
  } catch {
    /* 浏览器可能限制偏好存储。 */
  }
  return request({ op: 'home', catalogSha, lastId })
}

/** 读取项目列表的基本信息。
 * @returns {Promise<ProjectSummary[]>} 按最近修改时间排列的全部项目。
 */
export function listProjects(): Promise<ProjectSummary[]> {
  return request({ op: 'list' })
}

/** 只读取一个项目的统计。
 * @param {string} id 项目标识。
 * @returns {Promise<ProjectSummary>} 最新项目摘要。
 */
export function getProjectSummary(id: string): Promise<ProjectSummary> {
  return request({ op: 'summary', id })
}

/** 打开一个项目的素材、原件及人工决定。
 * @param {string} id 项目标识。
 * @returns {Promise<LoadedProject>} 同一时点的完整项目。
 */
export async function loadProject(id: string): Promise<LoadedProject> {
  const project = await request<LoadedProject>({ op: 'load', id })
  try {
    localStorage.setItem(lastProjectKey, id)
  } catch {
    /* 项目本身已成功读取。 */
  }
  return project
}

/** 在独立事务中修改项目名称。
 * @param {string} id 项目标识。
 * @param {string} name 新的非空名称。
 * @returns {Promise<ProjectSummary>} 已保存名称后的项目。
 */
export function renameProject(id: string, name: string): Promise<ProjectSummary> {
  return request({ op: 'profile', id, profile: { name }, nameOnly: true })
}

/** 一次事务内保存项目资料，可清空可选字段。
 * @param {string} id 项目标识。
 * @param {ProjectProfile} profile 完整编辑草稿。
 * @returns {Promise<ProjectSummary>} 保存后的项目摘要。
 */
export function saveProjectProfile(id: string, profile: ProjectProfile): Promise<ProjectSummary> {
  return request({ op: 'profile', id, profile })
}

/** 持久保存一个图鉴的人工决定。
 * @param {string} id 项目标识。
 * @param {number} itemId 来自项目图鉴的 ID。
 * @param {boolean} collected 当前收集状态。
 * @returns {Promise<ProjectSummary>} 决定写入后的项目统计。
 */
export function setCollected(id: string, itemId: number, collected: boolean): Promise<ProjectSummary> {
  return request({ op: 'collect', id, itemId, collected })
}

/** 将原始文件与队列记录原子存入项目。
 * @param {string} id 项目标识。
 * @param {File} file 本地视频或截图。
 * @param {AssetKind} kind 素材类型。
 * @param {AssetMeta} meta 画面尺寸与秒数。
 * @param {TaskSettings} settings 当前识别设置。
 * @param {string} modelVersion OCR 模型版本。
 * @returns {Promise<ProjectAsset>} 已入库的素材。
 */
export function addAsset(
  id: string,
  file: File,
  kind: AssetKind,
  meta: AssetMeta,
  settings: TaskSettings,
  modelVersion: string,
): Promise<ProjectAsset> {
  return request({ op: 'add', id, file, kind, meta, settings, modelVersion })
}

/** 落盘一批新证据，保留先前已经写入的帧和全部人工选择。
 * @param {string} id 项目标识。
 * @param {string} assetId 素材标识。
 * @param {AssetStatus} status 当前识别状态。
 * @param {number} elapsedMs 自本次开始以来的毫秒数。
 * @param {FrameEvidence[]} frames 本批返回的帧，可为空。
 * @param {string} error 本次素材的错误说明。
 * @param {boolean} claim 是否从队列排他领取素材。
 * @param {string} lease 本次运行的唯一标识，防止迟到的跨页回包覆盖重试。
 * @returns {Promise<ProjectSummary>} 写入后的项目统计。
 */
export function saveAssetProgress(
  id: string,
  assetId: string,
  status: AssetStatus,
  elapsedMs: number,
  frames: FrameEvidence[],
  error?: string,
  claim = false,
  lease?: string,
): Promise<ProjectSummary> {
  return request({ op: 'progress', id, assetId, status, elapsedMs, frames, error, claim, lease })
}

/** 重置单份素材的结果并重新排队，人工决定独立保留。
 * @param {string} id 项目标识。
 * @param {string} assetId 素材标识。
 * @returns {Promise<ProjectSummary>} 重置后的项目统计。
 */
export function resetAsset(id: string, assetId: string): Promise<ProjectSummary> {
  return request({ op: 'reset', id, assetId })
}

/** 通过 SHA-256 核对并恢复指定来源的原始文件。
 * @param {string} id 项目标识。
 * @param {string} assetId 要恢复的来源。
 * @param {File} file 用户选择的原始素材。
 * @returns {Promise<ProjectSummary>} 按实际重新关联文件计算的统计。
 */
export function relinkAsset(id: string, assetId: string, file: File): Promise<ProjectSummary> {
  return request({ op: 'relink', id, assetId, file })
}

/** 导出项目最终收集状态及随项目保留的 Wiki 手账数据。
 * @param {string} id 项目标识。
 * @returns {Promise<Blob>} Wiki v4 手账 JSON。
 */
export function exportProject(id: string): Promise<Blob> {
  return request({ op: 'export', id })
}

/** 比较当前项目和导入文件中的收集状态。
 * @param {string} id 项目标识。
 * @param {Blob} file Wiki v3 或 v4 文件。
 * @returns {Promise<ImportPreview>} 待确认的数量和版本。
 */
export function previewImport(id: string, file: Blob): Promise<ImportPreview> {
  return request({ op: 'previewImport', id, file })
}

/** 将已确认的手账应用到所选项目。
 * @param {string} id 项目标识。
 * @param {Blob} file 预览过的文件。
 * @param {number} revision 用户确认的项目版本。
 * @returns {Promise<ProjectSummary>} 导入后的统计。
 */
export function importProject(id: string, file: Blob, revision: number): Promise<ProjectSummary> {
  return request({ op: 'import', id, file, revision })
}

/** 删除本项目的原片、证据、素材记录和人工决定。
 * @param {string} id 项目标识。
 * @returns {Promise<void>} 删除事务已提交。
 */
export function deleteProject(id: string): Promise<void> {
  return request({ op: 'delete', id })
}

/** 读取设备级共享资源和存储估算。
 * @returns {Promise<StorageUsage>} 本源共享空间用量。
 */
export function storageUsage(): Promise<StorageUsage> {
  return request({ op: 'usage' })
}

/** 提交已确认的清理操作，项目变更时拒绝沿用旧确认。
 * @param {string} id 项目 ID。
 * @param {CleanupTarget} target 清理的数据或原件。
 * @param {number} revision 用户确认时看到的项目版本。
 * @returns {Promise<ProjectSummary>} 已落盘的空间统计。
 */
export function cleanProjectData(
  id: string,
  target: CleanupTarget,
  revision: number,
): Promise<ProjectSummary> {
  return request({ op: 'cleanup', id, target, revision })
}
