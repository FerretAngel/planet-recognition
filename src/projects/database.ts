/** 在独立线程事务中保存项目和每个素材的增量证据，并交换 Wiki 手账。 */

import { sha256 } from '@noble/hashes/sha2.js'
import { type DBSchema, type IDBPDatabase, openDB } from 'idb'
import { type Catalog, loadCatalog } from '../catalog'
import type { ModelResources } from '../models'
import type { FrameEvidence } from '../recognition/types'
import { deriveResults } from '../tasks/results'
import { type ImportPreview, type Journal, journalIds, makeJournal, readJournal } from './journal'
import { type ProjectProfile, validateProfile } from './profile'
import type {
  CollectionOverrides,
  DataRequest,
  LoadedAsset,
  LoadedProject,
  ProjectAsset,
  ProjectSummary,
  StorageUsage,
} from './types'
import { canControl, type ProgressReceipt, type QueueUpdate } from './types'
import { validateAsset, validateCatalog, validateFrames } from './validate'

/** 独立于任何识别素材的项目元信息。 */
interface ProjectRecord extends ProjectProfile {
  /** 项目标识。 */
  id: string
  /** 创建时间。 */
  createdAt: number
  /** 最近修改时间。 */
  updatedAt: number
  /** 项目版本序号。 */
  revision: number
  /** 图鉴快照版本。 */
  catalogSha: string
  /** 上次导入的 Wiki 手账，保留其他专题及附加字段。 */
  journal?: Journal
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
  /** 最近一次进入队尾的顺序，各项目共享。 */
  queuedAt?: number
  /** 此次执行在收尾，只允许追加证据，状态由用户决定。 */
  interrupted?: boolean
  /** 独占本轮进度写入的运行令牌。 */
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
function jsonBlob(value: unknown): Blob {
  return new Blob([JSON.stringify(value)], { type: 'application/json' })
}

/** 构造复合主键的项目或素材前缀范围。
 * @param {string[]} prefix 项目标识和可选的素材标识。
 * @returns {IDBKeyRange} 匹配后缀为字符串或数字的所有记录。
 */
function range(...prefix: string[]): IDBKeyRange {
  return IDBKeyRange.bound(prefix, [...prefix, []])
}

/** 分块校验图片或视频，避免大文件完整载入内存。
 * @param {Blob} blob 原始文件。
 * @param {Function} [onProgress] 完成一批字节后通知请求方。
 * @returns {Promise<string>} SHA-256 小写十六进制。
 */
async function hashOriginal(blob: Blob, onProgress?: () => void): Promise<string> {
  const hash = sha256.create()
  const chunk = 2 * 1024 * 1024
  for (let offset = 0; offset < blob.size; offset += chunk) {
    hash.update(new Uint8Array(await blob.slice(offset, offset + chunk).arrayBuffer()))
    if ((offset + chunk) % (32 * 1024 ** 2) === 0) onProgress?.()
  }
  return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 读出项目固定的快照，支持跨设备导入时附带的图鉴。
 * @param {IDBPDatabase<ProjectsDB>} db 本地项目库。
 * @param {string} sha 图鉴 Git 版本。
 * @returns {Promise<Catalog>} 项目使用的六类快照。
 */
async function catalogFor(db: IDBPDatabase<ProjectsDB>, sha: string): Promise<Catalog> {
  const portable = await db.get('catalogs', sha)
  if (!portable) return loadCatalog(sha)
  // 旧备份的图鉴仍固定到原 Wiki 提交，同一提交可采用补全了分组标题的本地快照。
  if ((portable.revision ?? 1) < 3) return (await installedCatalog(portable)) ?? portable
  return portable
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
  const bytes = {
    originals: 0,
    evidence: 0,
    automatic: 0,
    manual,
    metadata: jsonBlob(project).size - manual,
    total: 0,
  }
  for (const record of assets) {
    bytes.originals += record.originalBytes
    bytes.evidence += record.evidenceBytes
    const automatic = jsonBlob(record.automaticIds).size - 2
    bytes.automatic += automatic
    bytes.metadata += jsonBlob(record).size - automatic
  }
  bytes.total = bytes.originals + bytes.evidence + bytes.metadata + bytes.automatic + bytes.manual
  const { overrides: _overrides, journal: _journal, ...summary } = project
  return {
    ...summary,
    collectedCount: collectedIds(project.overrides, assets).size,
    assetCount: assets.length,
    bytes,
  }
}

/** 使用同一版本的时间和本地格式初始命名。
 * @param {string} catalogSha 项目固定词库的版本。
 * @param {string} [name] 指定项目名称，省略时使用本地创建时间。
 * @returns {ProjectRecord} 尚未写入的项目记录。
 */
function newProject(catalogSha: string, name?: string): ProjectRecord {
  const createdAt = Date.now()
  const date = new Date(createdAt)
  const [month, day, hour, minute] = [
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
  ].map((n) => String(n).padStart(2, '0'))
  return {
    id: crypto.randomUUID(),
    name: name ?? `${date.getFullYear()}-${month}-${day} ${hour}:${minute}`,
    createdAt,
    updatedAt: createdAt,
    revision: 1,
    catalogSha,
    overrides: {},
  }
}

/** 从首页恢复项目，仅在库为空时创建初始项目。检查和创建共享写事务，多个标签页会依次执行。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {string} catalogSha 启动时已缓存的图鉴版本。
 * @param {string|null} lastId 最近一次成功打开的项目 ID。
 * @returns {Promise<string>} 首页应打开的项目 ID。
 */
async function homeProject(
  db: IDBPDatabase<ProjectsDB>,
  catalogSha: string,
  lastId: string | null,
): Promise<string> {
  const tx = db.transaction('projects', 'readwrite')
  if (lastId && (await tx.store.getKey(lastId))) return lastId
  const projects = await tx.store.getAll()
  if (projects.length)
    return projects.reduce((latest, row) => (row.updatedAt > latest.updatedAt ? row : latest)).id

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
  const tx = db.transaction(['projects', 'assets', 'frames', 'originals'])
  const [project, records] = await Promise.all([
    tx.objectStore('projects').get(id).then(requireProject),
    tx.objectStore('assets').getAll(range(id)),
  ])
  records.sort((a, b) => a.asset.createdAt - b.asset.createdAt || a.asset.id.localeCompare(b.asset.id))
  const stored = await Promise.all(records.map((record) => readAsset(tx, record, originals)))
  const assets: LoadedAsset[] = []
  for (const source of stored) assets.push(await decodeAsset(source))
  const catalog = await catalogFor(db, project.catalogSha)
  return { summary: summarize(project, records), overrides: project.overrides, catalog, assets }
}

/** 同一事务中读取的素材记录和文件句柄。 */
interface StoredAsset {
  /** 素材基本信息与自动收集结果。 */
  record: AssetRecord
  /** 按帧号排列的 JSON 文件。 */
  blobs: Blob[]
  /** 请求原片时取得的本地文件。 */
  original?: Blob
}

/** 在同一项目事务中读取一份素材的证据文件和可选原片。
 * @param {IDBPTransaction} tx 素材及项目的一致性事务。
 * @param {AssetRecord} record 素材基本信息与识别摘要。
 * @param {boolean} originals 是否读取原片。
 * @returns {Promise<StoredAsset>} 尚未解析帧 JSON 的素材。
 */
async function readAsset(
  tx: import('idb').IDBPTransaction<ProjectsDB, ['projects', 'assets', 'frames', 'originals'], 'readonly'>,
  record: AssetRecord,
  originals: boolean,
): Promise<StoredAsset> {
  const key: [string, string] = [record.projectId, record.asset.id]
  const [blobs, original] = await Promise.all([
    tx.objectStore('frames').getAll(range(...key)),
    originals ? tx.objectStore('originals').get(key) : undefined,
  ])
  return { record, blobs, original }
}

/** 分批解析证据，限制多素材项目同时打开的文件数。
 * @param {StoredAsset} source 在同一事务中读取的素材。
 * @returns {Promise<LoadedAsset>} 带已提交帧的素材快照。
 */
async function decodeAsset({ record, blobs, original }: StoredAsset): Promise<LoadedAsset> {
  const frames: FrameEvidence[] = []
  for (let i = 0; i < blobs.length; i += 128) {
    frames.push(...(await Promise.all(blobs.slice(i, i + 128).map((blob) => blob.text().then(JSON.parse)))))
  }
  return { ...record.asset, automaticIds: record.automaticIds, original, frames }
}

/** 已校验证据中有可靠彩色判断的图鉴 ID，用于项目摘要。
 * @param {FrameEvidence[]} frames 当前素材的一批新帧。
 * @param {Catalog} catalog 项目完整图鉴。
 * @param {ProjectAsset} asset 带有固定阈值的素材。
 * @returns {number[]} 本批自动收集到的 ID。
 */
function automaticIds(frames: FrameEvidence[], catalog: Catalog, asset: ProjectAsset): number[] {
  return deriveResults(frames, catalog, asset.settings).flatMap((card) =>
    card.lit && card.itemId !== null ? [card.itemId] : [],
  )
}

/** 记录一次修改并返回同一事务完成后的统计，避免回包包含其他事务的时点。
 * @param {IDBPTransaction} tx 允许更新项目、读取素材的进行中事务。
 * @param {ProjectRecord} project 已更改的项目信息。
 * @returns {Promise<ProjectSummary>} 已提交且空间计数一致的摘要。
 */
async function finish(tx: ProjectTransaction, project: ProjectRecord): Promise<ProjectSummary> {
  project.updatedAt = Date.now()
  project.revision++
  const [, assets] = await Promise.all([
    tx.objectStore('projects').put(project),
    tx.objectStore('assets').getAll(range(project.id)),
    tx.done,
  ])
  return summarize(project, assets)
}

/** 修改项目、素材、证据和原件的事务。 */
type ProjectTransaction = import('idb').IDBPTransaction<
  ProjectsDB,
  ['projects', 'assets', 'frames', 'originals'],
  'readwrite'
>

/** 以统一的事务顺序访问项目相关的数据，避免跨标签的修改丢失。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @returns {ProjectTransaction} 可操作原件和进度的项目事务。
 */
function editProject(db: IDBPDatabase<ProjectsDB>): ProjectTransaction {
  return db.transaction(['projects', 'assets', 'frames', 'originals'], 'readwrite')
}

/** 在同一个写事务中分配全局队尾位置，避免同毫秒操作或系统时钟回拨改变顺序。
 * @param {ProjectTransaction} tx 持有素材写锁的事务。
 * @returns {Promise<number>} 当前所有已派发任务之后的首个位置。
 */
async function queueTail(tx: ProjectTransaction): Promise<number> {
  const records = await tx.objectStore('assets').getAll()
  return records.reduce(
    (tail, record) =>
      record.asset.status === 'queued' || record.asset.status === 'running'
        ? Math.max(tail, (record.queuedAt ?? record.asset.createdAt) + 1)
        : tail,
    Date.now(),
  )
}

/** 在已存在的项目上提交一个增量请求。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {DataRequest} action 已分派的一次项目或素材修改。
 * @param {Function} [onProgress] 原片校验的进度通知。
 * @returns {Promise<ProjectSummary | ProjectAsset | QueueUpdate | ProgressReceipt | null>} 修改后的统计或新素材记录。
 */
async function mutate(
  db: IDBPDatabase<ProjectsDB>,
  action: Extract<
    DataRequest,
    { op: 'profile' | 'collect' | 'add' | 'reset' | 'relink' | 'progress' | 'cleanup' | 'control' }
  >,
  onProgress?: () => void,
): Promise<ProjectSummary | ProjectAsset | QueueUpdate | ProgressReceipt | null> {
  // 哈希、读取共享库以及帧数据解析均在写事务之前完成。
  const before = requireProject(await db.get('projects', action.id))
  const catalog =
    action.op === 'collect' || action.op === 'progress' ? await catalogFor(db, before.catalogSha) : undefined
  const digest =
    action.op === 'add' || action.op === 'relink' ? await hashOriginal(action.file, onProgress) : undefined
  const tx = editProject(db)
  try {
    const project = requireProject(await tx.objectStore('projects').get(action.id))
    if (action.op === 'profile') {
      const profile = validateProfile(action.profile)
      if (action.nameOnly) project.name = profile.name
      else Object.assign(project, profile)
      return await finish(tx, project)
    }
    if (action.op === 'collect') {
      if (typeof action.collected !== 'boolean' || !catalog?.items.some((item) => item.id === action.itemId))
        throw new Error('图鉴不属于本项目')
      project.overrides[String(action.itemId)] = action.collected
      return await finish(tx, project)
    }
    const assets = tx.objectStore('assets')
    const originals = tx.objectStore('originals')
    const frames = tx.objectStore('frames')
    if (action.op === 'control') {
      const status = action.action === 'start' ? 'queued' : action.action === 'pause' ? 'paused' : 'stopped'
      const assetIds: string[] = []
      const interrupts: string[] = []
      let position = status === 'queued' ? await queueTail(tx) : 0
      for (const assetId of new Set(action.assetIds)) {
        const key: [string, string] = [project.id, assetId]
        const record = await assets.get(key)
        if (!record || !canControl(record.asset, action.action)) continue
        if (status === 'queued') {
          if (!record.originalBytes) continue
          record.queuedAt = position++
        } else if (record.asset.status === 'running' && record.lease) {
          record.interrupted = true
          interrupts.push(record.lease)
        }
        record.asset.status = status
        await assets.put(record, key)
        assetIds.push(assetId)
      }
      return { summary: await finish(tx, project), status, assetIds, interrupts }
    }
    if (action.op === 'cleanup') {
      if (project.revision !== action.revision) throw new Error('项目已更新，请刷新页面后重新确认。')
      const records = await assets.getAll(range(project.id))
      if (records.some((r) => r.asset.status === 'running'))
        throw new Error('项目有进行中的识别，请先停止该任务。')
      const target = action.target
      if (target.kind === 'original') {
        const record = records.find((r) => r.asset.id === target.assetId)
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
      return await finish(tx, project)
    }
    if (action.op === 'add') {
      if (!digest) throw new Error('缺少原始素材校验值')
      const asset: ProjectAsset = {
        ...action.meta,
        id: crypto.randomUUID(),
        kind: action.kind,
        name: action.file.name,
        type: action.file.type,
        size: action.file.size,
        sha256: digest,
        createdAt: Date.now(),
        status: 'ready',
        frameCount: 0,
        elapsedMs: 0,
        settings: action.settings,
        modelVersion: action.modelVersion,
      }
      validateAsset(asset)
      await Promise.all([
        originals.add(action.file, [project.id, asset.id]),
        assets.add(
          {
            projectId: project.id,
            asset,
            automaticIds: [],
            evidenceBytes: 0,
            originalBytes: action.file.size,
          },
          [project.id, asset.id],
        ),
      ])
      await finish(tx, project)
      return asset
    }
    const key: [string, string] = [project.id, action.assetId]
    const record = await assets.get(key)
    if (!record) throw new Error('项目中找不到该素材')
    const asset = record.asset
    if (action.op === 'relink') {
      if (action.file.size !== asset.size || digest !== asset.sha256)
        throw new Error('所选文件与原始素材不一致')
      await originals.put(action.file, key)
      record.originalBytes = action.file.size
    } else if (action.op === 'reset') {
      if (
        !['stopped', 'error'].includes(asset.status) &&
        !(asset.status === 'paused' && asset.evidenceCleared)
      )
        throw new Error('素材当前无法重新识别。')
      if (!(await originals.count(key))) throw new Error('重新识别前请先关联原始素材')
      await frames.delete(range(...key))
      record.queuedAt = await queueTail(tx)
      delete record.interrupted
      asset.status = 'queued'
      asset.frameCount = 0
      asset.elapsedMs = 0
      delete asset.error
      delete asset.evidenceCleared
      delete record.lease
      record.evidenceBytes = 0
      record.automaticIds = []
    } else {
      if (asset.evidenceCleared) throw new Error('该素材的证据已被清理，请重新开始识别。')
      if (action.claim) {
        // 只有持有该素材跨页锁的调度器才可接管中断的 running 状态。
        const eligible = asset.status === 'queued' || (asset.status === 'running' && action.recover)
        if (!eligible || action.status !== 'running' || !(await originals.count(key))) {
          if (action.reportStatus) {
            await tx.done
            return null
          }
          throw new Error('素材暂时无法领取或已在其他页面运行')
        }
        delete record.interrupted
        record.lease = action.lease
      } else if (action.lease !== record.lease) throw new Error('素材识别已在其他页面重新开始')
      if (
        !record.interrupted &&
        ['finished', 'error', 'stopped'].includes(asset.status) &&
        asset.status !== action.status
      )
        throw new Error('素材已经结束，请重新打开项目')
      if (!catalog) throw new Error('缺少项目图鉴')
      const ids = new Set(catalog.items.map((item) => item.id))
      validateFrames(action.frames, ids, asset)
      const fresh: FrameEvidence[] = []
      // 仅首次出现的源帧增加计数；重复提交不会重复占用或生成两份证据。
      const seen = await Promise.all(action.frames.map((frame) => frames.count([...key, frame.index])))
      const writes = []
      for (const [i, frame] of action.frames.entries()) {
        if (seen[i]) continue
        const blob = jsonBlob(frame)
        writes.push(frames.add(blob, [...key, frame.index]))
        record.evidenceBytes += blob.size
        fresh.push(frame)
      }
      await Promise.all(writes)
      record.automaticIds = [...new Set([...record.automaticIds, ...automaticIds(fresh, catalog, asset)])]
      asset.elapsedMs = Math.max(action.elapsedMs, asset.elapsedMs)
      asset.frameCount += fresh.length
      if (!record.interrupted) asset.status = action.status
      else if (action.status !== 'running') {
        delete record.interrupted
        delete record.lease
      }
      if (action.error) asset.error = action.error
      else delete asset.error
      validateAsset(asset)
      if (asset.status === 'finished') {
        const last = await frames.openKeyCursor(range(...key), 'prev')
        if (!last || last.key[2] + 1 !== asset.frameCount) throw new Error('已完成素材的帧号不连续')
      }
    }
    await assets.put(record, key)
    const summary = await finish(tx, project)
    return action.op === 'progress' && action.reportStatus ? { summary, status: asset.status } : summary
  } catch (error) {
    // 即使先前已有部分写入，业务校验失败也要整体回滚。
    try {
      tx.abort()
    } catch {
      /* 浏览器已自动终止的事务无需再次中止。 */
    }
    await tx.done.catch(() => undefined)
    throw error
  }
}

/** 打开与运行时共享的本地图鉴资源库。
 * @returns {Promise<IDBPDatabase>} 可以读取已安装版本及共享资源大小的数据库。
 */
function wikiDB() {
  return openDB('planet-project-catalog', 1, {
    upgrade(database) {
      database.createObjectStore('versions', { keyPath: 'sha' })
      database.createObjectStore('settings')
    },
  })
}

/** 优先复用本机已经安装的同一版本，导入独立快照时单独持久化一次。
 * @param {Catalog} incoming 待创建项目携带的图鉴。
 * @returns {Promise<Catalog | undefined>} 已安装的快照。
 */
async function installedCatalog(incoming: Catalog): Promise<Catalog | undefined> {
  const wiki = await wikiDB()
  try {
    return await wiki.get('versions', incoming.sha)
  } finally {
    wiki.close()
  }
}

/** 创建独立的空项目，固定创建时的词库。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {Catalog} incoming 项目使用的目录。
 * @returns {Promise<ProjectSummary>} 新项目摘要。
 */
async function create(db: IDBPDatabase<ProjectsDB>, incoming: Catalog): Promise<ProjectSummary> {
  validateCatalog(incoming)
  const installed = await installedCatalog(incoming)
  const catalog = installed ?? (await db.get('catalogs', incoming.sha)) ?? incoming
  const project = newProject(catalog.sha)
  const tx = db.transaction(['projects', 'catalogs'], 'readwrite')
  await tx.objectStore('projects').add(project)
  if (!installed) await tx.objectStore('catalogs').put(catalog, catalog.sha)
  await tx.done
  return summarize(project, [])
}

/** 预览或原子应用 Wiki 手账，素材、自动识别结果与证据由独立存储维护。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @param {DataRequest} action 导入文件以及确认时的项目版本。
 * @returns {Promise<ImportPreview|ProjectSummary>} 差异预览或应用后的项目摘要。
 */
async function restoreJournal(
  db: IDBPDatabase<ProjectsDB>,
  action: Extract<DataRequest, { op: 'import' | 'previewImport' }>,
): Promise<ImportPreview | ProjectSummary> {
  const { journal, version } = await readJournal(action.file)
  const before = requireProject(await db.get('projects', action.id))
  const incoming = journalIds(journal, await catalogFor(db, before.catalogSha))
  // 预览与确认使用同一种比较。写事务重新读取项目，避免覆盖同时提交的人工修改。
  const tx = db.transaction(['projects', 'assets'], action.op === 'import' ? 'readwrite' : 'readonly')
  const [project, records] = await Promise.all([
    tx.objectStore('projects').get(action.id).then(requireProject),
    tx.objectStore('assets').getAll(range(action.id)),
  ])
  const current = collectedIds(project.overrides, records)
  const removed = [...current].filter((id) => !incoming.has(id))
  if (action.op === 'previewImport') {
    return {
      revision: project.revision,
      version,
      dataVersion: journal.dataVersion,
      total: incoming.size,
      added: [...incoming].filter((id) => !current.has(id)).length,
      removed: removed.length,
    }
  }
  const store = tx.objectStore('projects')
  if (!store.put || project.revision !== action.revision)
    throw new Error('项目已更新，请重新选择手账文件并确认变化')
  for (const id of incoming) project.overrides[id] = true
  for (const id of removed) project.overrides[id] = false
  project.journal = journal
  project.updatedAt = Date.now()
  project.revision++
  await store.put(project)
  await tx.done
  return summarize(project, records)
}

/** 统计实际保存的共享模型、图鉴与浏览器估算。
 * @param {IDBPDatabase<ProjectsDB>} db 项目库。
 * @returns {Promise<StorageUsage>} 共享资源逻辑大小和本源配额。
 */
async function usage(db: IDBPDatabase<ProjectsDB>): Promise<StorageUsage> {
  const modelDB = await openDB('planet-ocr-resources', 1, {
    upgrade(database) {
      database.createObjectStore('models')
    },
  })
  const wiki = await wikiDB()
  try {
    const [models, catalogs, portable, estimate] = await Promise.all([
      modelDB.getAll('models') as Promise<ModelResources[]>,
      wiki.getAll('versions'),
      db.getAll('catalogs'),
      navigator.storage?.estimate?.().catch(() => undefined),
    ])
    return {
      models: models.reduce(
        (sum, m) =>
          sum +
          m.detection.byteLength +
          m.recognition.byteLength +
          new Blob([m.detectionConfig, m.recognitionConfig]).size +
          jsonBlob(m.dictionary).size,
        0,
      ),
      catalogs: [...catalogs, ...portable].reduce((sum, c) => sum + jsonBlob(c).size, 0),
      usage: estimate?.usage,
      quota: estimate?.quota,
    }
  } finally {
    modelDB.close()
    wiki.close()
  }
}

/** 在调度线程执行独立的数据库请求，所有事务在返回前完成。
 * @param {DataRequest} action 项目操作与参数。
 * @param {Function} [onProgress] 长操作的存活通知。
 * @returns {Promise<T>} 对应操作的结果，存储失败时拒绝。
 */
export async function executeData<T = unknown>(action: DataRequest, onProgress?: () => void): Promise<T> {
  let db: IDBPDatabase<ProjectsDB> | undefined
  try {
    db = await openDB<ProjectsDB>('planet-projects', 1, {
      upgrade(database) {
        database.createObjectStore('projects', { keyPath: 'id' })
        for (const store of ['assets', 'originals', 'frames', 'catalogs'] as const)
          database.createObjectStore(store)
      },
    })
    let result: unknown
    switch (action.op) {
      case 'create':
        result = await create(db, action.catalog)
        break
      case 'home':
        result = await homeProject(db, action.catalogSha, action.lastId)
        break
      case 'cleanup':
      case 'profile':
      case 'collect':
      case 'add':
      case 'reset':
      case 'relink':
      case 'progress':
      case 'control':
        result = await mutate(db, action, onProgress)
        break
      case 'queue': {
        const tx = db.transaction(['assets', 'projects'])
        const [records, projects] = await Promise.all([
          tx.objectStore('assets').getAll(),
          tx.objectStore('projects').getAll(),
        ])
        const names = new Map(projects.map((project) => [project.id, project.name]))
        result = records
          .filter(
            (record) =>
              record.originalBytes > 0 &&
              (record.asset.status === 'queued' || record.asset.status === 'running'),
          )
          .map(({ projectId, asset, queuedAt }) => ({
            projectId,
            projectName: names.get(projectId),
            assetId: asset.id,
            name: asset.name,
            createdAt: queuedAt ?? asset.createdAt,
          }))
          .sort((a, b) => a.createdAt - b.createdAt || a.assetId.localeCompare(b.assetId))
        break
      }
      case 'job': {
        const tx = db.transaction(['projects', 'assets', 'frames', 'originals'])
        const [project, record] = await Promise.all([
          tx.objectStore('projects').get(action.id).then(requireProject),
          tx.objectStore('assets').get([action.id, action.assetId]),
        ])
        if (!record) throw new Error('项目中找不到该素材')
        const [asset, catalog] = await Promise.all([
          readAsset(tx, record, true).then(decodeAsset),
          catalogFor(db, project.catalogSha),
        ])
        result = { asset, catalog }
        break
      }
      case 'load':
        result = await load(db, action.id, true)
        break
      case 'export':
      case 'summary': {
        const tx = db.transaction(['projects', 'assets'])
        const [project, records] = await Promise.all([
          tx.objectStore('projects').get(action.id).then(requireProject),
          tx.objectStore('assets').getAll(range(action.id)),
        ])
        if (action.op === 'export') {
          const ids = collectedIds(project.overrides, records)
          const catalog = await catalogFor(db, project.catalogSha)
          result = jsonBlob(makeJournal(project.journal, catalog, ids))
        } else result = summarize(project, records)
        break
      }
      case 'list': {
        const tx = db.transaction(['projects', 'assets'])
        const [projects, assets] = await Promise.all([
          tx.objectStore('projects').getAll(),
          tx.objectStore('assets').getAll(),
        ])
        const grouped = new Map<string, AssetRecord[]>()
        for (const asset of assets) {
          const siblings = grouped.get(asset.projectId)
          if (siblings) siblings.push(asset)
          else grouped.set(asset.projectId, [asset])
        }
        result = projects
          .map((project) => summarize(project, grouped.get(project.id) ?? []))
          .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        break
      }
      case 'usage':
        result = await usage(db)
        break
      case 'delete': {
        const tx = db.transaction(['projects', 'assets', 'originals', 'frames', 'catalogs'], 'readwrite')
        const project = requireProject(await tx.objectStore('projects').get(action.id))
        const records = await tx.objectStore('assets').getAll(range(action.id))
        if (records.some((record) => record.asset.status === 'running'))
          throw new Error('项目有进行中的识别，请先停止该任务。')
        await Promise.all([
          tx.objectStore('projects').delete(action.id),
          ...(['assets', 'frames', 'originals'] as const).map((store) =>
            tx.objectStore(store).delete(range(action.id)),
          ),
        ])
        if (!(await tx.objectStore('projects').getAll()).some((p) => p.catalogSha === project.catalogSha)) {
          await tx.objectStore('catalogs').delete(project.catalogSha)
        }
        await tx.done
        break
      }
      case 'import':
      case 'previewImport':
        result = await restoreJournal(db, action)
        break
    }
    return result as T
  } catch (error) {
    if (error instanceof DOMException && error.name === 'QuotaExceededError') {
      throw new Error('本地存储空间不足，请清理空间后重试')
    }
    throw error
  } finally {
    db?.close()
  }
}
