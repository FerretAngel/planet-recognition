/** 在独立线程执行备份交换、历史事务和空间统计。 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { sha256 } from '@noble/hashes/sha2.js'
import { loadCatalog, type Catalog } from '../catalog'
import type { ModelResources } from '../models'
import { deriveResults, type Edits } from '../tasks/results'
import type { Thresholds } from '../tasks/settings'
import { findEvidenceSample, openVideo } from '../video'
import type { DataRequest, HistoryTask, LoadedTask, StorageUsage, TaskBytes, TaskSummary } from './types'
import { validateCatalog, validateEdits, validateTask } from './validate'

/** 任务元信息和修改独立于逐帧记录、视频和共享快照。 */
interface HistoryDB extends DBSchema {
  /** 历史列表按此 store 轻量读取。 */
  summaries: { key: string; value: TaskSummary }
  /** 大型证据以 UTF-8 JSON Blob 存储。 */
  frames: { key: string; value: Blob }
  /** 手动修改和用于重新分类的阈值。 */
  revisions: { key: string; value: { edits: Edits; thresholds: Thresholds } }
  /** 任务原片，导入时可缺失。 */
  videos: { key: string; value: Blob }
  /** 迁移时带入且本地资源库缺失的词库。 */
  catalogs: { key: string; value: Catalog }
}

/** 将可序列化的数据计算成实际 UTF-8 字节或备份文件。
 * @param {unknown} value 业务数据。
 * @returns {Blob} JSON 文件内容。
 */
function jsonBlob(value: unknown): Blob {
  return new Blob([JSON.stringify(value)], { type: 'application/json' })
}

/** 分块核对原片，避免一次读取整个视频到内存。
 * @param {Blob} video 本地录屏。
 * @returns {Promise<string>} 小写 SHA-256。
 */
async function videoHash(video: Blob): Promise<string> {
  const hash = sha256.create()
  const step = 2 * 1024 * 1024
  for (let start = 0; start < video.size; start += step) {
    hash.update(new Uint8Array(await video.slice(start, start + step).arrayBuffer()))
    if ((start + step) % (32 * 1024 ** 2) === 0) self.postMessage({ progress: true })
  }
  return Array.from(hash.digest(), n => n.toString(16).padStart(2, '0')).join('')
}

/** 读取任务实际使用的版本，支持导入设备上没有的旧快照。
 * @param {IDBPDatabase<HistoryDB>} db 任务数据库。
 * @param {string} sha 任务引用版本。
 * @returns {Promise<Catalog>} 对应词库。
 */
async function catalogFor(db: IDBPDatabase<HistoryDB>, sha: string): Promise<Catalog> {
  return (await db.get('catalogs', sha)) ?? (await loadCatalog(sha))
}

/** 读取一个任务的元数据、修正记录及证据。需要时才加载视频。
 * @param {IDBPDatabase<HistoryDB>} db 任务数据库。
 * @param {string} id 唯一 ID。
 * @param {boolean} withVideo 是否读取原片。
 * @returns {Promise<LoadedTask>} 同一事务的一致性快照。
 */
async function load(db: IDBPDatabase<HistoryDB>, id: string, withVideo: boolean): Promise<LoadedTask> {
  const tx = db.transaction(['summaries','frames','revisions','videos'], 'readonly')
  const [summary, evidence, revision, video] = await Promise.all([
    tx.objectStore('summaries').get(id), tx.objectStore('frames').get(id), tx.objectStore('revisions').get(id),
    withVideo ? tx.objectStore('videos').get(id) : undefined,
  ])
  if (!summary || !evidence || !revision) throw new Error('任务不存在或已被删除')
  const { bytes: _bytes, frameCount: _frames, litCount: _lit, revision: _revision, ...metadata } = summary
  const [frames, catalog] = await Promise.all([evidence.text().then(JSON.parse), catalogFor(db, summary.catalogSha)])
  return { summary, catalog, video, task: { ...metadata, ...revision, frames } }
}

/** 指定应用显示数据字节总和。
 * @param {TaskBytes} parts 各类资源统计。
 * @returns {TaskBytes} 更新后的空间估算。
 */
function total(parts: TaskBytes): TaskBytes {
  return { ...parts, total: parts.video + parts.evidence + parts.metadata + parts.edits }
}

/** 创建一个完整或部分任务的原子记录。
 * @param {IDBPDatabase<HistoryDB>} db 数据库。
 * @param {HistoryTask} task 完整业务数据。
 * @param {Catalog} catalog 图鉴快照。
 * @param {Blob} video 原始视频，可缺失。
 * @param {boolean} portable 是否需要保留迁移快照。
 * @returns {Promise<TaskSummary>} 已提交任务的摘要。
 */
async function insert(db: IDBPDatabase<HistoryDB>, task: HistoryTask, catalog: Catalog, video?: Blob, portable = false): Promise<TaskSummary> {
  validateTask(task, catalog)
  if (video) {
    if (video.size !== task.videoMeta.size) throw new Error('原视频文件大小与任务不一致')
    const digest = await videoHash(video)
    if (task.videoMeta.sha256 && task.videoMeta.sha256 !== digest) throw new Error('原视频内容与任务不一致')
    task.videoMeta = { ...task.videoMeta, sha256: digest }
  }
  const { frames, edits, thresholds, ...metadata } = task
  const evidence = jsonBlob(frames)
  const revision = { edits, thresholds }
  const summary: TaskSummary = {
    ...metadata, litCount: deriveResults(frames, catalog, thresholds, edits).filter(c => c.lit).length,
    frameCount: frames.length, revision: 1,
    bytes: total({ video: video?.size || 0, evidence: evidence.size, edits: jsonBlob(revision).size, metadata: jsonBlob(metadata).size, total: 0 }),
  }
  const tx = db.transaction(['summaries','frames','revisions','videos','catalogs'], 'readwrite')
  const writes: Promise<unknown>[] = [
    tx.objectStore('summaries').add(summary, task.id), tx.objectStore('frames').add(evidence, task.id),
    tx.objectStore('revisions').add(revision, task.id), tx.done,
  ]
  if (video) writes.push(tx.objectStore('videos').add(video, task.id))
  if (portable) writes.push(tx.objectStore('catalogs').put(catalog, catalog.sha))
  await Promise.all(writes)
  return summary
}

/** 更新已保存草稿时使用乐观锁避免历史列表、编辑页跨标签相互覆盖。
 * @param {IDBPDatabase<HistoryDB>} db 任务数据库。
 * @param {Extract<DataRequest,{op:'edit'}>} action 编辑及可选预期版本。
 * @returns {Promise<TaskSummary>} 编辑后的摘要。
 */
async function edit(db: IDBPDatabase<HistoryDB>, action: Extract<DataRequest, {op:'edit'}>): Promise<TaskSummary> {
  const { task, catalog, summary } = await load(db, action.id, false)
  const { edits, thresholds } = action
  validateEdits(edits, thresholds, validateCatalog(catalog))
  const litCount = deriveResults(task.frames, catalog, thresholds, edits).filter(c => c.lit).length
  const revision = { edits, thresholds }
  const tx = db.transaction(['summaries','revisions'], 'readwrite')
  const current = await tx.objectStore('summaries').get(action.id)
  if (!current || current.revision !== (action.revision ?? summary.revision)) throw new Error('任务已被删除或发生其他修改，请重新打开后保存')
  const updated = { ...current, revision: current.revision + 1, litCount, bytes: total({ ...current.bytes, edits: jsonBlob(revision).size }) }
  await Promise.all([tx.objectStore('summaries').put(updated, action.id), tx.objectStore('revisions').put(revision, action.id), tx.done])
  return updated
}

/** 校验原片元信息、哈希及实际证据时间戳后再保存视频。
 * @param {IDBPDatabase<HistoryDB>} db 任务数据库。
 * @param {string} id 任务 ID。
 * @param {File} file 重新关联的本地文件。
 * @param {number} [expectedRevision] 发起关联时页面持有的版本。
 * @returns {Promise<TaskSummary>} 含新原片空间开销的摘要。
 */
async function relink(db: IDBPDatabase<HistoryDB>, id: string, file: File, expectedRevision?: number): Promise<TaskSummary> {
  const { task, summary } = await load(db, id, false)
  if (expectedRevision !== undefined && summary.revision !== expectedRevision) throw new Error('任务已在其他页面修改，请重新打开后关联')
  const meta = task.videoMeta
  if (file.size !== meta.size) throw new Error('所选视频大小与原视频不一致')
  const digest = await videoHash(file)
  if (meta.sha256 && digest !== meta.sha256) throw new Error('所选视频内容与原视频不一致')
  const video = await openVideo(file)
  try {
    if (video.width !== meta.width || video.height !== meta.height || Math.abs(video.duration - meta.duration) > 0.005) throw new Error('视频尺寸或时长不匹配')
    const ordered = [...task.frames].sort((a, b) => a.index - b.index)
    const locations = new Set([ordered[0], ordered[Math.floor(ordered.length / 2)], ordered.at(-1)])
    for (const frame of locations) {
      if (!frame) continue
      const sample = await findEvidenceSample(video, frame.timestampUs)
      sample.close()
    }
  } finally { video.input.dispose() }
  const tx = db.transaction(['summaries','videos'], 'readwrite')
  const current = await tx.objectStore('summaries').get(id)
  if (!current || current.revision !== summary.revision) throw new Error('任务已变化，请重新关联')
  const updated = { ...summary, revision: summary.revision + 1, videoMeta: { ...meta, sha256: digest }, bytes: total({ ...summary.bytes, video: file.size }) }
  await Promise.all([tx.objectStore('videos').put(file, id), tx.objectStore('summaries').put(updated, id), tx.done])
  return updated
}

/** 统计已缓存模型、已缓存词库和浏览器提供的配额。
 * @param {IDBPDatabase<HistoryDB>} db 任务数据库。
 * @returns {Promise<StorageUsage>} 共享资源字节数及浏览器估算。
 */
async function storageUsage(db: IDBPDatabase<HistoryDB>): Promise<StorageUsage> {
  const modelDB = await openDB('planet-ocr-resources', 1, { upgrade(store) { store.createObjectStore('models') } })
  const wikiDB = await openDB('planet-catalog', 1, { upgrade(store) { store.createObjectStore('versions', { keyPath:'sha' }); store.createObjectStore('settings') } })
  try {
    const [models, wikis, portable, estimate] = await Promise.all([
      modelDB.getAll('models') as Promise<ModelResources[]>, wikiDB.getAll('versions'), db.getAll('catalogs'),
      navigator.storage?.estimate?.().catch(() => undefined),
    ])
    return { models: models.reduce((sum, model) => sum + model.detection.byteLength + model.recognition.byteLength
      + new Blob([model.detectionConfig, model.recognitionConfig]).size + jsonBlob(model.dictionary).size, 0),
    catalogs: [...wikis,...portable].reduce((sum,catalog) => sum + jsonBlob(catalog).size, 0),
    usage: estimate?.usage, quota: estimate?.quota }
  } finally { modelDB.close(); wikiDB.close() }
}

/** 处理单次页面请求，在 Worker 中完成大型 JSON 解析或序列化。
 * @param {MessageEvent<DataRequest>} event 包含数据库操作及其参数。
 * @returns {Promise<void>} 将成功结果或明确错误发送回调用页。
 */
self.onmessage = async function handle(event: MessageEvent<DataRequest>): Promise<void> {
  let db: IDBPDatabase<HistoryDB> | undefined
  try {
    db = await openDB<HistoryDB>('planet-history', 1, { upgrade(database) {
      for (const store of ['summaries','frames','videos','revisions','catalogs'] as const) database.createObjectStore(store)
    } })
    const a = event.data
    let result: unknown
    switch (a.op) {
      case 'save': result = await insert(db, a.task, await catalogFor(db, a.task.catalogSha), a.video); break
      case 'load': result = await load(db, a.id, true); break
      case 'list': result = (await db.getAll('summaries')).sort((a,b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)); break
      case 'edit': result = await edit(db, a); break
      case 'relink': result = await relink(db, a.id, a.file, a.revision); break
      case 'usage': result = await storageUsage(db); break
      case 'delete': {
        const tx = db.transaction(['summaries','frames','videos','revisions','catalogs'], 'readwrite')
        const summary = await tx.objectStore('summaries').get(a.id)
        await Promise.all((['summaries','frames','videos','revisions'] as const).map(name => tx.objectStore(name).delete(a.id)))
        if (summary && !(await tx.objectStore('summaries').getAll()).some(item => item.catalogSha === summary.catalogSha)) {
          await tx.objectStore('catalogs').delete(summary.catalogSha)
        }
        await tx.done
        break
      }
      case 'exportSaved': {
        const { task, catalog } = await load(db, a.id, false)
        validateEdits(a.edits, a.thresholds, validateCatalog(catalog))
        result = jsonBlob({ format: 'planet-recognition', version: 1, task: { ...task, edits: a.edits, thresholds: a.thresholds }, catalog })
        break
      }
      case 'export': {
        const catalog = a.catalog ?? await catalogFor(db, a.task.catalogSha)
        validateTask(a.task, catalog)
        result = jsonBlob({ format: 'planet-recognition', version: 1, task: a.task, catalog })
        break
      }
      case 'import': {
        const backup = JSON.parse(await a.file.text())
        if (backup?.format !== 'planet-recognition' || backup.version !== 1) throw new Error('无法识别该备份的格式或版本')
        validateTask(backup.task, backup.catalog)
        let installed: Catalog | undefined
        try { installed = await catalogFor(db, backup.catalog.sha) } catch { /* 备份中的词库用于跨设备恢复。 */ }
        const task = { ...backup.task, id: crypto.randomUUID() }
        result = await insert(db, task, installed ?? backup.catalog, undefined, !installed)
        break
      }
    }
    self.postMessage({ result })
  } catch (error) {
    self.postMessage({ error: error instanceof DOMException && error.name === 'QuotaExceededError' ? '本地存储空间不足，可先导出任务或清理历史后重试'
      : error instanceof Error ? error.message : String(error) })
  } finally { db?.close() }
}
