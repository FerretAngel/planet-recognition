/** 在独立线程事务中保存项目和每个素材的增量证据，并导入导出完整项目备份。 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { sha256 } from '@noble/hashes/sha2.js'
import { isRecognitionCategory, loadCatalog, type Catalog } from '../catalog'
import type { ModelResources } from '../models'
import type { FrameEvidence } from '../recognition/types'
import { deriveResults, exportLit } from '../tasks/results'
import type { CollectionOverrides, DataRequest, LoadedAsset, LoadedProject, ProjectAsset, ProjectSummary, StorageUsage } from './types'
import { validateAsset, validateCatalog, validateFrames, validateOverrides } from './validate'

/** 独立于任何识别素材的项目元信息。 */
interface ProjectRecord {
  /** 项目标识。 */
  id: string
  /** 项目名称。 */
  name: string
  /** 创建时间。 */
  createdAt: number
  /** 最近修改时间。 */
  updatedAt: number
  /** 项目版本序号。 */
  revision: number
  /** 图鉴快照版本。 */
  catalogSha: string
  /** 项目人工决定。 */
  overrides: CollectionOverrides
}

/** 素材记录携带快速汇总所需的索引。 */
interface AssetRecord {
  /** 所属项目。 */
  projectId: string
  /** 公开的素材元信息。 */
  asset: ProjectAsset
  /** 该素材曾有彩色证据的图鉴 ID。 */
  automaticIds: number[]
  /** 逐帧证据实际字节数。 */
  evidenceBytes: number
  /** 实际存储的原件字节数。 */
  originalBytes: number
  /** 独占本轮写入的运行令牌，重新排队时作废。 */
  lease?: string
}

/** 项目元数据、素材、原件、逐帧证据及迁移快照独立存储。 */
interface ProjectsDB extends DBSchema {
  /** 项目和人工标记。 */
  projects: { key: string; value: ProjectRecord }
  /** 按项目再按素材 ID 定位素材元信息。 */
  assets: { key: [string, string]; value: AssetRecord }
  /** 与素材使用同一复合键的原始文件。 */
  originals: { key: [string, string]; value: Blob }
  /** 每个来源内以显示帧号作为唯一键。 */
  frames: { key: [string, string, number]; value: Blob }
  /** 导入设备本地已有缓存之外的共享图鉴快照。 */
  catalogs: { key: string; value: Catalog }
}

/** 序列化项目数据，用于逻辑空间计量或可下载的备份。
 * @param {unknown} value 可序列化的数据。
 * @returns {Blob} UTF-8 JSON。
 */
function jsonBlob(value: unknown): Blob { return new Blob([JSON.stringify(value)], { type: 'application/json' }) }

/** 构造复合主键的项目或素材前缀范围。
 * @param {string[]} prefix 项目标识和可选的素材标识。
 * @returns {IDBKeyRange} 匹配后缀为字符串或数字的所有记录。
 */
function range(...prefix: string[]): IDBKeyRange { return IDBKeyRange.bound(prefix, [...prefix, []]) }

/** 分块校验图片或视频，避免大文件完整载入内存。
 * @param {Blob} blob 原始文件。
 * @returns {Promise<string>} SHA-256 小写十六进制。
 */
async function hashOriginal(blob: Blob): Promise<string> {
  const hash = sha256.create()
  const chunk = 2 * 1024 * 1024
  for (let offset = 0; offset < blob.size; offset += chunk) {
    hash.update(new Uint8Array(await blob.slice(offset, offset + chunk).arrayBuffer()))
    if ((offset + chunk) % (32 * 1024 ** 2) === 0) self.postMessage({ progress: true })
  }
  return Array.from(hash.digest(), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 读出项目固定的快照，支持跨设备导入时附带的图鉴。
 * @param {IDBPDatabase<ProjectsDB>} db 本地项目库。
 * @param {string} sha 图鉴 Git 版本。
 * @returns {Promise<Catalog>} 项目使用的六类快照。
 */
async function catalogFor(db: IDBPDatabase<ProjectsDB>, sha: string): Promise<Catalog> {
  return await db.get('catalogs', sha) ?? await loadCatalog(sha)
}

/** 保证删除或未知项目不会被后续迟到的任务写入。
 * @param {ProjectRecord | undefined} project 当前事务中读到的记录。
 * @returns {ProjectRecord} 已存在的项目。
 */
function requireProject(project?: ProjectRecord): ProjectRecord {
  if (!project) throw new Error('项目不存在或已被删除')
  return project
}

/** 跨素材去重自动收集结果，再将项目级人工决定应用于最终集合。
 * @param {CollectionOverrides} overrides 人工收集及取消决定。
 * @param {AssetRecord[]} assets 项目中的所有素材摘要。
 * @returns {Set<number>} 供项目计数和导出共同使用的最终 ID。
 */
function collectedIds(overrides: CollectionOverrides, assets: AssetRecord[]): Set<number> {
  const ids = new Set<number>()
  for (const asset of assets) for (const id of asset.automaticIds) ids.add(id)
  for (const [key, value] of Object.entries(overrides)) {
    if (value) ids.add(Number(key))
    else ids.delete(Number(key))
  }
  return ids
}

/** 计算单项目的逻辑占用和收集数量。
 * @param {ProjectRecord} project 项目元信息和用户选择。
 * @param {AssetRecord[]} assets 同项目的素材摘要。
 * @returns {ProjectSummary} 无须读取原片或逐帧记录的项目摘要。
 */
function summarize(project: ProjectRecord, assets: AssetRecord[]): ProjectSummary {
  const manual = jsonBlob(project.overrides).size - 2
  const bytes = { originals: 0, evidence: 0, automatic: 0, manual, metadata: jsonBlob(project).size - manual, total: 0 }
  for (const record of assets) {
    bytes.originals += record.originalBytes
    bytes.evidence += record.evidenceBytes
    const automatic = jsonBlob(record.automaticIds).size - 2
    bytes.automatic += automatic
    bytes.metadata += jsonBlob(record).size - automatic
  }
  bytes.total = bytes.originals + bytes.evidence + bytes.metadata + bytes.automatic + bytes.manual
  const { overrides: _overrides, ...summary } = project
  return { ...summary, collectedCount: collectedIds(project.overrides, assets).size, assetCount: assets.length, bytes }
}

/** 使用同一版本的时间和本地格式初始命名。
 * @param {string} catalogSha 项目固定词库的版本。
 * @param {string} [name] 指定项目名称，省略时使用本地创建时间。
 * @returns {ProjectRecord} 尚未写入的项目记录。
 */
function newProject(catalogSha: string, name?: string): ProjectRecord {
  const createdAt = Date.now()
  const date = new Date(createdAt)
  const [month, day, hour, minute] = [date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()].map(n => String(n).padStart(2,'0'))
  return { id: crypto.randomUUID(), name: name ?? `${date.getFullYear()}-${month}-${day} ${hour}:${minute}`,
    createdAt, updatedAt: createdAt, revision: 1, catalogSha, overrides: {} }
}

/** 从首页恢复项目，仅在库为空时创建初始项目。检查和创建共享写事务，多个标签页会依次执行。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {string} catalogSha 启动时已缓存的图鉴版本。
 * @param {string|null} lastId 最近一次成功打开的项目 ID。
 * @returns {Promise<string>} 首页应打开的项目 ID。
 */
async function homeProject(db: IDBPDatabase<ProjectsDB>, catalogSha: string, lastId: string | null): Promise<string> {
  const tx = db.transaction('projects', 'readwrite')
  if (lastId && await tx.store.getKey(lastId)) return lastId
  const projects = await tx.store.getAll()
  if (projects.length) return projects.reduce((latest, row) => row.updatedAt > latest.updatedAt ? row : latest).id

  const initial = newProject(catalogSha, '初始项目')
  await Promise.all([tx.store.add(initial), tx.done])
  return initial.id
}

/** 同一事务读取所有所需来源，在事务完成后再解析大型帧 JSON。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {string} id 项目 ID。
 * @param {boolean} originals 是否载入原始文件句柄。
 * @returns {Promise<LoadedProject>} 含项目内每个素材的独立证据列表。
 */
async function load(db: IDBPDatabase<ProjectsDB>, id: string, originals: boolean): Promise<LoadedProject> {
  const tx = db.transaction(['projects','assets','frames','originals'])
  const [project, records] = await Promise.all([
    tx.objectStore('projects').get(id).then(requireProject), tx.objectStore('assets').getAll(range(id)),
  ])
  records.sort((a,b) => a.asset.createdAt - b.asset.createdAt || a.asset.id.localeCompare(b.asset.id))
  const sources = await Promise.all(records.map(async ({ asset, automaticIds }) => {
    const [blobs, original] = await Promise.all([
      tx.objectStore('frames').getAll(range(id,asset.id)),
      originals ? tx.objectStore('originals').get([id,asset.id]) : undefined,
    ])
    return { asset, blobs, original, automaticIds }
  }))
  const catalog = await catalogFor(db, project.catalogSha)
  const assets: LoadedAsset[] = []
  for (const { asset, blobs, original, automaticIds } of sources) {
    const frames: FrameEvidence[] = []
    // 分批解码，避免同时创建整段录屏所有小 Blob 的异步读取。
    for (let i = 0; i < blobs.length; i += 128) {
      frames.push(...await Promise.all(blobs.slice(i,i+128).map(blob => blob.text().then(JSON.parse))))
    }
    assets.push({ ...asset, automaticIds, ...original && { original }, frames })
  }
  return { summary: summarize(project,records), overrides: project.overrides, catalog, assets }
}

/** 已校验证据中有可靠彩色判断的图鉴 ID，用于项目摘要。
 * @param {FrameEvidence[]} frames 当前素材的一批新帧。
 * @param {Catalog} catalog 项目完整图鉴。
 * @param {ProjectAsset} asset 带有固定阈值的素材。
 * @returns {number[]} 本批自动收集到的 ID。
 */
function automaticIds(frames: FrameEvidence[], catalog: Catalog, asset: ProjectAsset): number[] {
  return deriveResults(frames, catalog, asset.settings).flatMap(card => card.lit && card.itemId !== null ? [card.itemId] : [])
}

/** 记录一次修改并返回同一事务完成后的统计，避免回包包含其他事务的时点。
 * @param {IDBPTransaction} tx 允许更新项目、读取素材的进行中事务。
 * @param {ProjectRecord} project 已更改的项目信息。
 * @returns {Promise<ProjectSummary>} 已提交且空间计数一致的摘要。
 */
async function finish(tx: ProjectTransaction, project: ProjectRecord): Promise<ProjectSummary> {
  project.updatedAt = Date.now()
  project.revision++
  const [, assets] = await Promise.all([tx.objectStore('projects').put(project),tx.objectStore('assets').getAll(range(project.id)),tx.done])
  return summarize(project, assets)
}

/** 修改项目、素材、证据和原件的事务。 */
type ProjectTransaction = import('idb').IDBPTransaction<ProjectsDB, ['projects','assets','frames','originals'], 'readwrite'>

/** 以统一的事务顺序访问项目相关的数据，避免跨标签的修改丢失。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @returns {ProjectTransaction} 可操作原件和进度的项目事务。
 */
function editProject(db: IDBPDatabase<ProjectsDB>): ProjectTransaction {
  return db.transaction(['projects','assets','frames','originals'], 'readwrite')
}

/** 在已存在的项目上提交一个增量请求。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {DataRequest} action 已分派的一次项目或素材修改。
 * @returns {Promise<ProjectSummary | ProjectAsset>} 修改后的统计或新素材记录。
 */
async function mutate(db: IDBPDatabase<ProjectsDB>, action: Extract<DataRequest,{ op:'rename'|'collect'|'add'|'reset'|'relink'|'progress'|'cleanup' }>): Promise<ProjectSummary | ProjectAsset> {
  // 哈希、读取共享库以及帧数据解析均在写事务之前完成。
  const before = requireProject(await db.get('projects',action.id))
  const catalog = (action.op === 'collect' || action.op === 'progress') ? await catalogFor(db,before.catalogSha) : undefined
  const digest = (action.op === 'add' || action.op === 'relink') ? await hashOriginal(action.file) : undefined
  const tx = editProject(db)
  try {
    const project = requireProject(await tx.objectStore('projects').get(action.id))
    if (action.op === 'rename') {
      const name = action.name.trim()
      if (!name) throw new Error('项目名称不能为空')
      project.name = name
      return await finish(tx,project)
    }
    if (action.op === 'collect') {
      if (typeof action.collected !== 'boolean' || !catalog!.items.some(item => item.id === action.itemId)) throw new Error('图鉴不属于本项目')
      project.overrides[String(action.itemId)] = action.collected
      return await finish(tx,project)
    }
    const assets = tx.objectStore('assets')
    const originals = tx.objectStore('originals')
    const frames = tx.objectStore('frames')
    if (action.op === 'cleanup') {
      if (project.revision !== action.revision) throw new Error('项目已更新，请刷新页面后重新确认。')
      const records = await assets.getAll(range(project.id))
      if (records.some(r => r.asset.status === 'running')) throw new Error('项目有进行中的识别，请先停止该任务。')
      const target = action.target
      if (target.kind === 'original') {
        const record = records.find(r => r.asset.id === target.assetId)
        if (!record) throw new Error('项目中找不到该素材')
        const key: [string, string] = [project.id, target.assetId]
        await originals.delete(key)
        record.originalBytes = 0
        await assets.put(record, key)
      } else if (target.kind === 'manual') project.overrides = {}
      else {
        if (target.kind === 'evidence') await frames.delete(range(project.id))
        for (const record of records) {
          if (target.kind === 'automatic') record.automaticIds = []
          else if (target.kind === 'evidence' && record.evidenceBytes) {
            record.evidenceBytes = 0
            record.asset.evidenceCleared = true
          } else continue
          await assets.put(record, [project.id, record.asset.id])
        }
      }
      return await finish(tx,project)
    }
    if (action.op === 'add') {
      const asset: ProjectAsset = { ...action.meta, id: crypto.randomUUID(), kind: action.kind,
        name: action.file.name, type: action.file.type, size: action.file.size, sha256: digest!, createdAt: Date.now(),
        status: 'queued', frameCount: 0, elapsedMs: 0, settings: action.settings, modelVersion: action.modelVersion }
      validateAsset(asset)
      await Promise.all([originals.add(action.file,[project.id,asset.id]), assets.add({projectId:project.id, asset, automaticIds:[],
        evidenceBytes:0, originalBytes:action.file.size},[project.id,asset.id])])
      await finish(tx,project)
      return asset
    }
    const key: [string,string] = [project.id,action.assetId]
    const record = await assets.get(key)
    if (!record) throw new Error('项目中找不到该素材')
    const asset = record.asset
    if (action.op === 'relink') {
      if (action.file.size !== asset.size || digest !== asset.sha256) throw new Error('所选文件与原始素材不一致')
      await originals.put(action.file,key)
      record.originalBytes = action.file.size
    } else if (action.op === 'reset') {
      if (!await originals.count(key)) throw new Error('重新识别前请先关联原始素材')
      await frames.delete(range(...key))
      asset.status = 'queued'; asset.frameCount = 0; asset.elapsedMs = 0
      delete asset.error
      delete asset.evidenceCleared
      delete record.lease
      record.evidenceBytes = 0; record.automaticIds = []
    } else {
      if (asset.evidenceCleared) throw new Error('该素材的证据已被清理，请重新开始识别。')
      if (action.claim) {
        if (asset.status !== 'queued' || action.status !== 'running' || !await originals.count(key)) throw new Error('素材暂时无法领取或已在其他页面运行')
        record.lease = action.lease
      } else if (action.lease !== record.lease) throw new Error('素材识别已在其他页面重新开始')
      if (['finished','error','stopped'].includes(asset.status) && asset.status !== action.status) throw new Error('素材已经结束，请重新打开项目')
      const ids = new Set(catalog!.items.filter(item => isRecognitionCategory(item.category)).map(item => item.id))
      validateFrames(action.frames,ids,asset)
      const fresh: FrameEvidence[] = []
      // 仅首次出现的源帧增加计数；重复提交不会重复占用或生成两份证据。
      const seen = await Promise.all(action.frames.map(frame => frames.count([...key,frame.index])))
      const writes = []
      for (const [i,frame] of action.frames.entries()) {
        if (seen[i]) continue
        const blob = jsonBlob(frame)
        writes.push(frames.add(blob,[...key,frame.index]))
        record.evidenceBytes += blob.size
        fresh.push(frame)
      }
      await Promise.all(writes)
      record.automaticIds = [...new Set([...record.automaticIds, ...automaticIds(fresh,catalog!,asset)])]
      asset.elapsedMs = Math.max(action.elapsedMs,asset.elapsedMs)
      asset.frameCount += fresh.length
      asset.status = action.status
      if (action.error) asset.error = action.error
      else delete asset.error
      validateAsset(asset)
      if (asset.status === 'finished') {
        const last = await frames.openKeyCursor(range(...key),'prev')
        if (!last || last.key[2] + 1 !== asset.frameCount) throw new Error('已完成素材的帧号不连续')
      }
    }
    await assets.put(record,key)
    return await finish(tx,project)
  } catch (error) {
    // 即使先前已有部分写入，业务校验失败也要整体回滚。
    try { tx.abort() } catch { /* 浏览器已自动终止的事务无需再次中止。 */ }
    await tx.done.catch(() => undefined)
    throw error
  }
}

/** 打开与运行时共享的本地图鉴资源库。
 * @returns {Promise<IDBPDatabase>} 可以读取已安装版本及共享资源大小的数据库。
 */
function wikiDB() {
  return openDB('planet-project-catalog', 1, { upgrade(database) {
    database.createObjectStore('versions', { keyPath:'sha' })
    database.createObjectStore('settings')
  } })
}

/** 优先复用本机已经安装的同一版本，导入独立快照时单独持久化一次。
 * @param {Catalog} incoming 待创建项目携带的图鉴。
 * @returns {Promise<Catalog | undefined>} 已安装的快照。
 */
async function installedCatalog(incoming: Catalog): Promise<Catalog | undefined> {
  const wiki = await wikiDB()
  try { return await wiki.get('versions',incoming.sha) } finally { wiki.close() }
}

/** 备份校验通过后一次性创建项目，导入失败时无任何半成品可见。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {Catalog} incoming 项目或备份携带的快照。
 * @param {LoadedAsset[]} sources 导入的素材及证据，新项目为空数组。
 * @param {Pick<ProjectRecord,'name'|'createdAt'|'overrides'>} metadata 来自备份的项目设置。
 * @returns {Promise<ProjectSummary>} 新项目的空间及收集摘要。
 */
async function create(db: IDBPDatabase<ProjectsDB>, incoming: Catalog, sources: LoadedAsset[] = [],
  metadata?: Pick<ProjectRecord,'name'|'createdAt'|'overrides'>): Promise<ProjectSummary> {
  validateCatalog(incoming)
  const installed = await installedCatalog(incoming)
  const catalog = installed ?? await db.get('catalogs',incoming.sha) ?? incoming
  const ids = validateCatalog(catalog)
  const autoIds = new Set(catalog.items.filter(i => isRecognitionCategory(i.category)).map(i => i.id))
  const project = newProject(catalog.sha)
  if (metadata) {
    if (typeof metadata.name !== 'string' || !metadata.name.trim() || !Number.isSafeInteger(metadata.createdAt) || metadata.createdAt < 0)
      throw new Error('备份项目名称或创建时间无效')
    validateOverrides(metadata.overrides,ids)
    project.name = metadata.name.trim()
    project.createdAt = metadata.createdAt
    project.overrides = metadata.overrides
  }
  const sourceIds = new Set<string>()
  const records: AssetRecord[] = []
  const evidence: Array<{ key: [string,string,number]; blob: Blob }> = []
  for (const source of sources) {
    const {frames, id, name, type, size, width, height, duration, kind, sha256, createdAt, status, settings, modelVersion, elapsedMs, frameCount, error} = source
    const asset: ProjectAsset = {id, name, type, size, width, height, duration, kind, sha256, createdAt, status, settings, modelVersion, elapsedMs, frameCount, error}
    if (source.evidenceCleared === true) asset.evidenceCleared = true
    validateAsset(asset)
    validateFrames(frames,autoIds,asset)
    const collected = source.automaticIds ?? automaticIds(frames,catalog,asset)
    if (!Array.isArray(collected) || collected.some(item => !autoIds.has(item)) || new Set(collected).size !== collected.length)
      throw new Error('备份中的自动收集结果无效')
    if (sourceIds.has(id) || (asset.evidenceCleared ? frames.length !== 0 : frameCount !== frames.length) ||
        (status === 'queued' && frameCount > 0) ||
        (status === 'finished' && (!frameCount || frames.some(f => f.index >= frameCount)))) throw new Error('备份中的素材编号或帧数不一致')
    sourceIds.add(id)
    if (asset.status === 'running') asset.status = 'stopped'
    let evidenceBytes = 0
    for (const frame of frames) {
      const blob = jsonBlob(frame)
      evidenceBytes += blob.size
      evidence.push({ key:[project.id,id,frame.index], blob })
    }
    records.push({ projectId:project.id, asset, automaticIds:collected, evidenceBytes, originalBytes:0 })
  }
  const tx = db.transaction(['projects','assets','frames','catalogs'],'readwrite')
  const writes: Promise<unknown>[] = [tx.done,tx.objectStore('projects').add(project)]
  if (!installed) writes.push(tx.objectStore('catalogs').put(catalog,catalog.sha))
  for (const record of records) writes.push(tx.objectStore('assets').add(record,[project.id,record.asset.id]))
  for (const entry of evidence) writes.push(tx.objectStore('frames').add(entry.blob,entry.key))
  await Promise.all(writes)
  return summarize(project,records)
}

/** 统计实际保存的共享模型、图鉴与浏览器估算。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @returns {Promise<StorageUsage>} 共享资源逻辑大小和本源配额。
 */
async function usage(db: IDBPDatabase<ProjectsDB>): Promise<StorageUsage> {
  const modelDB = await openDB('planet-ocr-resources', 1, { upgrade(database) { database.createObjectStore('models') } })
  const wiki = await wikiDB()
  try {
    const [models, catalogs, portable, estimate] = await Promise.all([
      modelDB.getAll('models') as Promise<ModelResources[]>, wiki.getAll('versions'), db.getAll('catalogs'),
      navigator.storage?.estimate?.().catch(() => undefined),
    ])
    return { models:models.reduce((sum,m) => sum + m.detection.byteLength + m.recognition.byteLength
      + new Blob([m.detectionConfig,m.recognitionConfig]).size + jsonBlob(m.dictionary).size,0),
      catalogs:[...catalogs,...portable].reduce((sum,c) => sum + jsonBlob(c).size,0), usage:estimate?.usage, quota:estimate?.quota }
  } finally { modelDB.close(); wiki.close() }
}

/** 路由项目请求并将失败原因交给发起页面。
 * @param {MessageEvent<DataRequest>} event 单项项目操作。
 * @returns {Promise<void>} 结果已经发送并释放数据库连接。
 */
self.onmessage = async function handle(event: MessageEvent<DataRequest>): Promise<void> {
  let db: IDBPDatabase<ProjectsDB> | undefined
  try {
    db = await openDB<ProjectsDB>('planet-projects',1,{ upgrade(database) {
      database.createObjectStore('projects',{keyPath:'id'})
      for (const store of ['assets','originals','frames','catalogs'] as const) database.createObjectStore(store)
    } })
    const action = event.data
    let result: unknown
    switch (action.op) {
      case 'create': result = await create(db,action.catalog); break
      case 'home': result = await homeProject(db,action.catalogSha,action.lastId); break
      case 'cleanup': case 'rename': case 'collect': case 'add': case 'reset': case 'relink': case 'progress':
        result = await mutate(db,action); break
      case 'load': result = await load(db,action.id,true); break
      case 'collected': case 'summary': {
        const tx = db.transaction(['projects','assets'])
        const [project,records] = await Promise.all([tx.objectStore('projects').get(action.id).then(requireProject),
          tx.objectStore('assets').getAll(range(action.id))])
        if (action.op === 'collected') {
          const ids = collectedIds(project.overrides, records)
          const catalog = await catalogFor(db, project.catalogSha)
          result = jsonBlob(exportLit(Array.from(ids, itemId => ({ itemId, lit: true })), catalog))
        } else result = summarize(project, records)
        break
      }
      case 'list': {
        const tx = db.transaction(['projects','assets'])
        const [projects,assets] = await Promise.all([tx.objectStore('projects').getAll(),tx.objectStore('assets').getAll()])
        const grouped = new Map<string,AssetRecord[]>()
        for (const asset of assets) {
          const siblings = grouped.get(asset.projectId)
          if (siblings) siblings.push(asset)
          else grouped.set(asset.projectId,[asset])
        }
        result = projects.map(project => summarize(project,grouped.get(project.id) ?? []))
          .sort((a,b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        break
      }
      case 'usage': result = await usage(db); break
      case 'delete': {
        const tx = db.transaction(['projects','assets','originals','frames','catalogs'],'readwrite')
        const project = requireProject(await tx.objectStore('projects').get(action.id))
        await Promise.all([tx.objectStore('projects').delete(action.id),
          ...(['assets','frames','originals'] as const).map(store => tx.objectStore(store).delete(range(action.id)))])
        if (!(await tx.objectStore('projects').getAll()).some(p => p.catalogSha === project.catalogSha)) {
          await tx.objectStore('catalogs').delete(project.catalogSha)
        }
        await tx.done
        break
      }
      case 'export': {
        const { summary, overrides, assets, catalog } = await load(db,action.id,false)
        // 持久化失败时仅替换本次识别的证据，图鉴、收集决定和文件身份仍来自数据库快照。
        if (action.localAssets?.length) {
          const ids = new Set(catalog.items.filter(item => isRecognitionCategory(item.category)).map(item => item.id))
          for (const local of action.localAssets) {
            const source = assets.find(asset => asset.id === local.id)
            if (!source || source.sha256 !== local.sha256) throw new Error('待备份的识别结果不属于项目中的原始素材')
            const updated = { ...source, status: local.status, elapsedMs: local.elapsedMs, error: local.error,
              frameCount: local.frames.length, frames: local.frames }
            validateAsset(updated)
            validateFrames(updated.frames, ids, updated)
            if (updated.status === 'finished' && (!updated.frameCount || updated.frames.some(f => f.index >= updated.frameCount))) {
              throw new Error('待备份的完整素材缺少已完成的帧')
            }
            Object.assign(source, updated, { automaticIds: automaticIds(updated.frames, catalog, updated) })
          }
        }
        const { name, createdAt, catalogSha } = summary
        result = jsonBlob({format:'planet-recognition-project',version:1,project:{name,createdAt,catalogSha,overrides},catalog,assets})
        break
      }
      case 'import': {
        const backup = JSON.parse(await action.file.text())
        if (backup?.format !== 'planet-recognition-project' || backup.version !== 1 || !backup.project ||
          !backup.catalog || backup.project.catalogSha !== backup.catalog.sha || !Array.isArray(backup.assets)) throw new Error('项目备份的格式或版本无效')
        result = await create(db,backup.catalog,backup.assets,backup.project)
        break
      }
    }
    self.postMessage({ result })
  } catch (error) {
    self.postMessage({ error: error instanceof DOMException && error.name === 'QuotaExceededError' ? '本地存储空间不足，请导出项目或清理空间后重试'
      : error instanceof Error ? error.message : String(error) })
  } finally { db?.close() }
}
