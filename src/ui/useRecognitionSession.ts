/** 将项目持久化数据与后台识别事件合并为可订阅的页面视图。 */

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { Catalog } from '../catalog'
import { modelVersion } from '../models'
import * as db from '../projects'
import type { ImportPreview } from '../projects/journal'
import type { ProjectProfile } from '../projects/profile'
import type { QueueAction } from '../projects/types'
import type { FrameEvidence } from '../recognition/types'
import { background, type ProjectEvent } from '../tasks/background'
import { type ProjectItemResult, ProjectResultIndex } from '../tasks/results'
import type { TaskProgress } from '../tasks/scheduler'
import { loadSettings, saveSettings, type Thresholds } from '../tasks/settings'
import { waitForForeground } from '../tasks/watchdog'
import { openVideo } from '../video'

/** 一次页面发布所需的数据。 */
interface ProjectView {
  /** 当前项目摘要。 */
  project?: db.ProjectSummary
  /** 项目所用的六类词库。 */
  catalog: Catalog
  /** 原始文件与已返回证据。 */
  assets: db.LoadedAsset[]
  /** 按图鉴 ID 建立的识别证据索引。 */
  results: ReadonlyMap<number, ProjectItemResult>
  /** 已持久化的自动结果，清理原始证据后仍可独立读取。 */
  savedAutomatic: ReadonlySet<number>
  /** 项目的人工覆盖。 */
  overrides: db.CollectionOverrides
  /** 正在写入人工决定的卡片。 */
  pendingIds: ReadonlySet<number>
  /** 尚有最后一批结果等待重试保存的素材。 */
  unsavedIds: ReadonlySet<string>
  /** 当前用户选中的手账及已校验的导入差异。 */
  importPreview?: ImportPreview & { file: File }
  /** 新添加素材的识别参数。 */
  settings: Thresholds
  /** 当前素材及其进度。 */
  activeId?: string
  /** 调度器最近一次快照。 */
  progress?: TaskProgress
  /** 队列仍在运行或保存最后一批结果。 */
  running: boolean
  /** 当前数据操作。 */
  busy: string
  /** 应向用户展示的错误。 */
  error: string
}

/** 解析原始素材并从浏览器显示方向读取尺寸，限制文件打开时间。
 * @param {File} file 本地原件。
 * @param {db.AssetKind} kind 输入类型。
 * @param {AbortSignal} signal 项目退出时中止。
 * @returns {Promise<db.AssetMeta>} 源文件的实际尺寸和时长。
 */
async function inspect(file: File, kind: db.AssetKind, signal: AbortSignal): Promise<db.AssetMeta> {
  if (kind === 'image') {
    const image = await waitForForeground(createImageBitmap(file), {
      milliseconds: 30_000,
      message: '读取截图超时',
      signal,
      onLate: (item) => item.close(),
    })
    try {
      return { width: image.width, height: image.height, duration: 0 }
    } finally {
      image.close()
    }
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  try {
    const video = await waitForForeground(openVideo(file, controller.signal), {
      milliseconds: 30_000,
      message: '检查视频格式超时',
      signal: controller.signal,
      onLate: (item) => item.input.dispose(),
    })
    try {
      return { width: video.width, height: video.height, duration: video.duration }
    } finally {
      video.input.dispose()
    }
  } finally {
    signal.removeEventListener('abort', abort)
    abort()
  }
}

/** 下载导出结果，并释放临时 URL。
 * @param {Blob} blob 备份或收集清单。
 * @param {string} name 下载名称。
 * @returns {void} 将文件交给浏览器。
 */
function download(blob: Blob, name: string): void {
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  link.href = url
  link.download = name
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 30000)
  }
}

/** 对一个打开项目的全部素材和证据进行操作，使用同一份状态协调异步回包。 */
class ProjectSession {
  private state: ProjectView
  private index: ProjectResultIndex
  private readonly listeners = new Set<() => void>()
  private readonly frameIds = new Map<string, Set<number>>()
  private readonly statusRevisions = new Map<string, number>()
  private loadingEvents?: Exclude<ProjectEvent, { type: 'refresh' }>[]
  private loading?: Promise<void>
  private reloadRequested = false
  private resultsTimer?: number
  private controller = new AbortController()
  private operationCount = 0

  /** 使用当前发布词库渲染等待状态，加载完成后换成项目的实际版本。
   * @param {string} id 项目 ID。
   * @param {Catalog} catalog 发布时的词库。
   */
  constructor(
    private readonly id: string,
    catalog: Catalog,
  ) {
    this.index = new ProjectResultIndex(catalog)
    this.state = {
      catalog,
      assets: [],
      results: new Map(),
      savedAutomatic: new Set(),
      overrides: {},
      settings: loadSettings(),
      pendingIds: new Set(),
      unsavedIds: new Set(),
      running: false,
      busy: '正在打开项目',
      error: '',
    }
  }

  /** 读取稳定的页面快照。
   * @returns {ProjectView} 当前已发布状态。
   */
  snapshot = (): ProjectView => this.state

  /** 订阅项目变更。
   * @param {Function} notify 更新页面的回调。
   * @returns {Function} 解除订阅。
   */
  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => this.listeners.delete(notify)
  }

  /** 原子发布本次变更。
   * @param {Partial<ProjectView>} change 要更新的字段。
   * @returns {void} 唤醒订阅者。
   */
  private publish(change: Partial<ProjectView>) {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener()
  }

  /** 使用单调 revision 排除较早事务的覆盖。
   * @param {db.ProjectSummary} project 数据库返回的项目摘要。
   * @returns {void} 只发布较新的摘要。
   */
  private accept(project: db.ProjectSummary) {
    if (project.revision >= (this.state.project?.revision ?? 0)) this.publish({ project })
  }

  /** 更新单份素材，不替换同时添加或重新关联的其他素材。
   * @param {string} id 素材标识。
   * @param {Partial<db.LoadedAsset>} change 单素材变更。
   * @returns {void} 素材列表更新。
   */
  private updateAsset(id: string, change: Partial<db.LoadedAsset>) {
    this.publish({
      assets: this.state.assets.map((asset) => (asset.id === id ? { ...asset, ...change } : asset)),
    })
  }

  /** 运行有用户可见状态的数据操作，多个独立写入均结束后放开导航。
   * @param {string} label 操作名称。
   * @param {Function} operation 存储或导出操作。
   * @returns {Promise<boolean>} 本次操作是否成功。
   */
  private async perform(label: string, operation: () => Promise<void>): Promise<boolean> {
    this.operationCount++
    this.publish({ busy: label, error: '' })
    try {
      await operation()
      return true
    } catch (error) {
      this.publish({ error: error instanceof Error ? error.message : String(error) })
      return false
    } finally {
      if (!--this.operationCount) this.publish({ busy: '' })
    }
  }

  /** 合并并发刷新请求，读取期间继续接收证据，只向最终快照重放一次。
   * @returns {Promise<void>} 最新读事务及订阅缓存已经合并。
   */
  private readProject(): Promise<void> {
    if (this.loading) {
      this.reloadRequested = true
      return this.loading
    }
    const signal = this.controller.signal
    this.loadingEvents ??= []
    const events = this.loadingEvents
    for (const asset of this.state.assets) {
      if (this.state.unsavedIds.has(asset.id))
        events.push({
          type: 'unsaved',
          assetId: asset.id,
          frames: asset.frames,
          error: asset.error || '识别结果等待保存。',
        })
    }
    this.loading = (async () => {
      let project: db.LoadedProject
      do {
        this.reloadRequested = false
        project = await db.loadProject(this.id)
        if (signal.aborted) return
      } while (this.reloadRequested)
      this.rebuild(project.catalog, project.assets)
      for (const asset of project.assets) this.statusRevisions.set(asset.id, project.summary.revision)
      // 未结算或在快照之后已落盘的手动编辑优先。
      const newer = this.state.project && this.state.project.revision > project.summary.revision
      const overrides = newer ? this.state.overrides : { ...project.overrides }
      if (!newer) for (const id of this.state.pendingIds) overrides[id] = this.state.overrides[id]
      this.publish({
        project: newer ? this.state.project : project.summary,
        catalog: project.catalog,
        overrides,
        assets: project.assets,
      })
      this.loadingEvents = undefined
      for (const event of events) this.receive(event, project.summary.revision)
    })().finally(() => {
      this.loading = undefined
    })
    return this.loading
  }

  /** 恢复项目或在打开失败后重试。
   * @returns {Promise<boolean>} 是否读到持久化快照。
   */
  retryLoad = () => this.perform('正在打开项目', () => this.readProject())

  /** 在加载或移除某份旧证据后重建索引。
   * @param {Catalog} catalog 项目词库。
   * @param {db.LoadedAsset[]} assets 仍属于本项目的证据来源。
   * @returns {void} 保留全部人工覆盖。
   */
  private rebuild(catalog: Catalog, assets: db.LoadedAsset[]) {
    this.index = new ProjectResultIndex(catalog)
    const savedAutomatic = new Set<number>()
    this.frameIds.clear()
    for (const asset of assets) {
      this.frameIds.set(asset.id, new Set(asset.frames.map((frame) => frame.index)))
      const saved = asset.automaticIds && new Set(asset.automaticIds)
      if (saved) for (const id of saved) savedAutomatic.add(id)
      for (const frame of asset.frames) this.index.add(asset.id, frame, asset.settings, saved)
    }
    this.publish({ results: this.index.snapshot(), savedAutomatic })
  }

  /** 合并实时和重放的证据，限制图鉴结果的发布频率。
   * @param {db.LoadedAsset} asset 证据所属素材。
   * @param {FrameEvidence} frame 后台返回的源帧结果。
   * @returns {void} 每个源帧最多进入索引一次。
   */
  private appendFrame(asset: db.LoadedAsset, frame: FrameEvidence): void {
    let ids = this.frameIds.get(asset.id)
    if (!ids) {
      ids = new Set()
      this.frameIds.set(asset.id, ids)
    }
    if (ids.has(frame.index)) return
    ids.add(frame.index)
    asset.frames.push(frame)
    if (!this.index.add(asset.id, frame, asset.settings) || this.resultsTimer !== undefined) return
    this.resultsTimer = window.setTimeout(() => {
      this.resultsTimer = undefined
      this.publish({ results: this.index.snapshot() })
    }, 200)
  }

  /** 将订阅事件应用到当前项目。
   * @param {ProjectEvent} event 后台对当前项目的通知。
   * @param {number} snapshotRevision 初始化时已经加载的数据库版本。
   * @returns {void} 更新项目状态和识别结果。
   */
  private receive(event: ProjectEvent, snapshotRevision = -1): void {
    if (event.type === 'refresh') {
      void this.readProject().catch((error) => this.publish({ error: String(error) }))
      return
    }
    if (this.loadingEvents) {
      this.loadingEvents.push(event)
      return
    }
    if (event.type === 'queue') {
      const { summary, assetIds, status } = event.update
      const changed = new Set(
        assetIds.filter((id) => summary.revision > (this.statusRevisions.get(id) ?? -1)),
      )
      if (changed.size) {
        for (const id of changed) this.statusRevisions.set(id, summary.revision)
        this.publish({
          assets: this.state.assets.map((asset) => (changed.has(asset.id) ? { ...asset, status } : asset)),
        })
      }
      this.accept(summary)
      return
    }
    const asset = this.state.assets.find((item) => item.id === event.assetId)
    if (!asset) return
    if (event.type === 'frame') {
      this.appendFrame(asset, event.frame)
      return
    }
    const unsavedIds = new Set(this.state.unsavedIds)
    if (event.type === 'unsaved') {
      for (const frame of event.frames) this.appendFrame(asset, frame)
      unsavedIds.add(asset.id)
      this.updateAsset(asset.id, { status: 'error', error: event.error, frameCount: asset.frames.length })
      this.publish({ unsavedIds, error: event.error })
      return
    }
    unsavedIds.delete(asset.id)
    this.publish({ unsavedIds })
    if (event.summary.revision <= Math.max(snapshotRevision, this.statusRevisions.get(asset.id) ?? -1)) return
    this.statusRevisions.set(asset.id, event.summary.revision)
    this.accept(event.summary)
    this.updateAsset(asset.id, {
      status: event.status,
      frameCount: asset.frames.length,
      error: event.error,
      elapsedMs: event.elapsedMs ?? asset.elapsedMs,
    })
  }

  /** 挂载时订阅后台队列，离开项目只释放该视图的监听。
   * @returns {Function} 解除本项目的订阅。
   */
  mount = () => {
    this.controller = new AbortController()
    this.loadingEvents = []
    const sync = () => {
      const { active, error } = background.snapshot()
      const current = active?.projectId === this.id ? active : undefined
      if (
        current?.progress !== this.state.progress ||
        current?.assetId !== this.state.activeId ||
        (error && error !== this.state.error)
      ) {
        this.publish({
          running: !!current,
          progress: current?.progress,
          activeId: current?.assetId,
          ...(error && { error }),
        })
      }
    }
    const unsubscribe = background.subscribe(sync)
    const unwatch = background.watchProject(this.id, (event) => this.receive(event))
    sync()
    void this.retryLoad()
    return () => {
      unsubscribe()
      unwatch()
      window.clearTimeout(this.resultsTimer)
      this.resultsTimer = undefined
      this.controller.abort()
    }
  }

  /** 保存用户确认的项目资料。
   * @param {ProjectProfile} profile 项目名称和游戏内资料。
   * @returns {Promise<boolean>} 写入是否成功。
   */
  saveProfile = (profile: ProjectProfile) =>
    this.perform('正在保存项目资料', async () => {
      this.accept(await db.saveProjectProfile(this.id, profile))
    })

  /** 查询卡片最终收集状态，以人工决定覆盖全部素材。
   * @param {number} id 图鉴 ID。
   * @returns {boolean} 当前收集状态。
   */
  isCollected = (id: number) =>
    this.state.overrides[id] ??
    (this.state.savedAutomatic.has(id) || this.state.results.get(id)?.autoCollected === true)

  /** 即时提交单项人工决定，保留同时返回的证据和其他卡片的编辑。
   * @param {number} id 图鉴 ID。
   * @param {boolean} value 收集决定。
   * @returns {Promise<void>} 写入成功或回滚本卡。
   */
  setCollected = async (id: number, value: boolean) => {
    if (!this.state.project || this.state.pendingIds.has(id)) return
    const previous = this.state.overrides[id]
    this.publish({
      overrides: { ...this.state.overrides, [id]: value },
      error: '',
      pendingIds: new Set([...this.state.pendingIds, id]),
    })
    try {
      this.accept(await db.setCollected(this.id, id, value))
    } catch (error) {
      const overrides = { ...this.state.overrides }
      if (previous === undefined) delete overrides[id]
      else overrides[id] = previous
      this.publish({ overrides, error: `收集状态保存失败。${String(error)}` })
    } finally {
      const pendingIds = new Set(this.state.pendingIds)
      pendingIds.delete(id)
      this.publish({ pendingIds })
    }
  }

  /** 保存新加入素材使用的参数，已有素材维持独立快照。
   * @param {Thresholds} values 用户输入。
   * @returns {boolean} 是否通过校验并保存。
   */
  configure = (values: Thresholds) => {
    try {
      saveSettings({ ...values, workers: background.getBudget() })
      this.publish({ settings: values, error: '' })
      return true
    } catch (error) {
      this.publish({ error: String(error) })
      return false
    }
  }

  /** 批量添加原件；单份文件出错时继续保存其余文件。
   * @param {File[]} files 视频和截图的选择结果。
   * @returns {Promise<boolean>} 批次是否完成保存。
   */
  addFiles = async (files: File[]) => {
    if (!files.length || !this.state.project) return false
    const settings = { ...this.state.settings, workers: background.getBudget() }
    const signal = this.controller.signal
    return this.perform('正在添加素材', async () => {
      const errors: string[] = []
      for (const file of files) {
        if (signal.aborted) return
        const image =
          file.type.startsWith('image/') ||
          (!file.type.startsWith('video/') && /\.(?:png|jpe?g|webp|avif|gif|bmp|heic|heif)$/i.test(file.name))
        const kind = image ? 'image' : 'video'
        try {
          const meta = await inspect(file, kind, signal)
          if (signal.aborted) return
          const asset = await db.addAsset(this.id, file, kind, meta, settings, modelVersion)
          this.publish({ assets: [...this.state.assets, { ...asset, frames: [], original: file }] })
        } catch (reason) {
          errors.push(`${file.name}：${String(reason)}`)
        }
      }
      if (signal.aborted) return
      this.accept(await db.getProjectSummary(this.id))
      if (errors.length) throw new Error(errors.join('\n'))
    })
  }

  /** 将一次用户操作限定于选中的素材，由调度器持久化并通知页面。
   * @param {QueueAction} action 用户选择的队列操作。
   * @param {string[]} ids 本次单条或批量操作的目标。
   * @returns {Promise<boolean>} 是否成功提交。
   */
  control = (action: QueueAction, ids: string[]) =>
    this.perform({ start: '正在加入队列', pause: '正在暂停', stop: '正在停止识别' }[action], () =>
      background.control(action, this.id, ids),
    )

  /** 重试后台保留的未保存结果。
   * @param {string} id 素材 ID。
   * @returns {Promise<boolean>} 是否完成持久化。
   */
  retrySave = (id: string) =>
    this.perform('正在保存识别结果', () => background.command('retrySave', this.id, id))

  /** 重新识别异常或中断的素材，仅替换该素材的证据。
   * @param {string} id 素材 ID。
   * @returns {Promise<boolean>} 是否已重新入队。
   */
  retryAsset = (id: string) =>
    this.perform('正在重新排队', async () => {
      const asset = this.state.assets.find((item) => item.id === id)
      if (!asset?.original || this.state.activeId === id || this.state.unsavedIds.has(id))
        throw new Error('请等待当前队列和保存完成后重试')
      this.accept(await db.resetAsset(this.id, id))
      await this.retryLoad()
      await background.command('wake', this.id)
    })

  /** 将导入备份缺少的原件重新关联到指定素材。
   * @param {string} id 素材 ID。
   * @param {File} file 本地选择的对应视频或截图。
   * @returns {Promise<boolean>} 是否通过内容校验。
   */
  relink = (id: string, file: File) =>
    this.perform('正在关联原件', async () => {
      this.accept(await db.relinkAsset(this.id, id, file))
      this.updateAsset(id, { original: file })
      await background.command('wake', this.id)
    })

  /** 导出当前项目的 Wiki 手账文件。
   * @returns {Promise<boolean>} 是否成功下载。
   */
  writeExport = () =>
    this.perform('正在导出手账', async () => {
      const { project, unsavedIds } = this.state
      if (!project || unsavedIds.size) throw new Error('请先保存识别结果再导出手账')
      download(await db.exportProject(this.id), `${project.name}-手账-v4.json`)
    })

  /** 比较用户选中的文件与当前项目。
   * @param {File} file 待导入手账。
   * @returns {Promise<boolean>} 是否已取得预览。
   */
  previewImport = (file: File) =>
    this.perform('正在读取手账', async () => {
      this.publish({ importPreview: undefined })
      const preview = await db.previewImport(this.id, file)
      this.publish({ importPreview: { ...preview, file } })
    })

  /** 关闭预览并释放文件引用。
   * @returns {void} 当前项目保持原状态。
   */
  cancelImport = () => this.publish({ importPreview: undefined })

  /** 将预览过的手账写入原项目并更新图鉴。
   * @returns {Promise<boolean>} 是否成功更新本地收集状态。
   */
  applyImport = () =>
    this.perform('正在导入手账', async () => {
      const preview = this.state.importPreview
      if (!preview) return
      this.cancelImport()
      await db.importProject(this.id, preview.file, preview.revision)
      await this.readProject()
    })
}

/** 在路由生命周期内订阅一个项目。
 * @param {{id:string,catalog:Catalog}} props 项目 ID 和初始化的公开词库。
 * @returns {object} 项目视图和队列控制。
 */
export function useRecognitionSession({ id, catalog }: { id: string; catalog: Catalog }) {
  const session = useMemo(() => new ProjectSession(id, catalog), [id, catalog])
  const state = useSyncExternalStore(session.subscribe, session.snapshot)
  useEffect(() => session.mount(), [session])
  return {
    ...state,
    saveProfile: session.saveProfile,
    isCollected: session.isCollected,
    setCollected: session.setCollected,
    addFiles: session.addFiles,
    control: session.control,
    relink: session.relink,
    configure: session.configure,
    retryAsset: session.retryAsset,
    retryLoad: session.retryLoad,
    retrySave: session.retrySave,
    writeExport: session.writeExport,
    previewImport: session.previewImport,
    cancelImport: session.cancelImport,
    applyImport: session.applyImport,
  }
}
