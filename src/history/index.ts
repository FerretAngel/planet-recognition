/** 历史、备份与原片绑定的页面入口；各项工作由独立 Data Worker 执行。 */
import type { Catalog } from '../catalog'
import type { Edits } from '../tasks/results'
import type { Thresholds } from '../tasks/settings'
import type { DataRequest, HistoryTask, LoadedTask, StorageUsage, TaskSummary } from './types'
export type { HistoryTask, LoadedTask, StorageUsage, TaskBytes, TaskSummary, VideoMeta } from './types'

/** 发送一次数据操作，处理完成或出错后释放线程。
 * @param {DataRequest} request 已类型化的数据操作。
 * @returns {Promise<T>} 已提交的操作结果。
 */
function request<T>(request: DataRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./data.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => {
      worker.terminate()
      if (data.error) reject(new Error(data.error))
      else resolve(data.result)
    }
    worker.onerror = event => { worker.terminate(); reject(new Error(event.message || '数据线程运行失败')) }
    worker.onmessageerror = () => { worker.terminate(); reject(new Error('数据线程返回内容损坏')) }
    try { worker.postMessage(request) } catch (error) { worker.terminate(); reject(error) }
  })
}

/** 新建历史任务，一次保存元数据、证据和原片。编辑已有记录用 saveEdits。
 * @param {HistoryTask} task 完整或已停止的任务。
 * @param {Blob} video 可选原片。
 * @returns {Promise<TaskSummary>} 成功入库的摘要。
 */
export function saveTask(task: HistoryTask, video?: Blob): Promise<TaskSummary> {
  return request({ op: 'save', task, video })
}

/** 打开历史任务的完整上下文。
 * @param {string} id 本地任务 ID。
 * @returns {Promise<LoadedTask>} 含原片及原词库的业务任务。
 */
export function loadTask(id: string): Promise<LoadedTask> { return request({ op: 'load', id }) }

/** 保存人工修正和结果阈值。
 * @param {string} id 任务 ID。
 * @param {Edits} edits 编辑草稿。
 * @param {Thresholds} thresholds 当前结果阈值。
 * @param {number} expectedRevision 页面加载时的摘要版本。
 * @returns {Promise<TaskSummary>} 新版本历史摘要。
 */
export function saveEdits(id: string, edits: Edits, thresholds: Thresholds, expectedRevision?: number): Promise<TaskSummary> {
  return request({ op: 'edit', id, edits, thresholds, revision: expectedRevision })
}

/** 按创建时间倒序读取历史摘要。
 * @returns {Promise<TaskSummary[]>} 无视频和逐帧数据的列表。
 */
export function listTasks(): Promise<TaskSummary[]> { return request({ op: 'list' }) }

/** 删除任务及专属资源。
 * @param {string} id 待删除任务 ID。
 * @returns {Promise<void>} 删除事务已提交。
 */
export function deleteTask(id: string): Promise<void> { return request({ op: 'delete', id }) }

/** 读取本应用资源和存储估算。
 * @returns {Promise<StorageUsage>} 模型、图鉴及浏览器估算用量。
 */
export function storageUsage(): Promise<StorageUsage> { return request({ op: 'usage' }) }

/** 生成含当前草稿、完整证据和任务词库的可移植备份。
 * @param {HistoryTask} task 当前业务任务。
 * @param {Catalog} catalog 未入库任务可直接传入页面词库。
 * @returns {Promise<Blob>} 可下载的 JSON 文档。
 */
export function exportBackup(task: HistoryTask, catalog?: Catalog): Promise<Blob> { return request({ op: 'export', task, catalog }) }

/** 从数据库直接在 Worker 中读取证据，再叠加当前页面草稿生成完整备份。
 * @param {string} id 已保存的任务 ID。
 * @param {Edits} edits 当前修改。
 * @param {Thresholds} thresholds 当前结果阈值。
 * @returns {Promise<Blob>} 含草稿和原始证据的 JSON。
 */
export function exportSavedBackup(id: string, edits: Edits, thresholds: Thresholds): Promise<Blob> {
  return request({ op: 'exportSaved', id, edits, thresholds })
}

/** 导入完整备份，新建独立历史任务。
 * @param {Blob} file 用户选择的 JSON 文件。
 * @returns {Promise<TaskSummary>} 新建记录的摘要。
 */
export function importBackup(file: Blob): Promise<TaskSummary> { return request({ op: 'import', file }) }

/** 核验兼容性后关联录屏。
 * @param {string} id 目标历史任务。
 * @param {File} file 用户选择的本地视频。
 * @param {number} [expectedRevision] 页面中的历史版本，防止旧草稿绑定新版本。
 * @returns {Promise<TaskSummary>} 已持久化的视频关联结果。
 */
export function relinkVideo(id: string, file: File, expectedRevision?: number): Promise<TaskSummary> {
  return request({ op: 'relink', id, file, revision: expectedRevision })
}
