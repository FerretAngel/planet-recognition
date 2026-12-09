/** 在一个项目内串行运行视频和截图，按素材保存证据，独立提交人工收集决定。 */
import { useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react'
import type { Catalog } from '../catalog'
import * as db from '../projects'
import { modelVersion } from '../models'
import type { FrameEvidence } from '../recognition/types'
import { exportLit, ProjectResultIndex, type ProjectItemResult } from '../tasks/results'
import { RecognitionTask, type TaskProgress } from '../tasks/scheduler'
import { loadSettings, maxWorkers, saveSettings, type TaskSettings } from '../tasks/settings'
import { waitForForeground } from '../tasks/watchdog'
import { openVideo, type DecodedFrame } from '../video'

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
  /** 所有尚未落盘的证据已经导出了完整备份。 */
  backedUpUnsaved: boolean
  /** 新添加素材的识别参数。 */
  settings: TaskSettings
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
      milliseconds: 30_000, message: '读取截图超时', signal, onLate: item => item.close(),
    })
    try { return { width: image.width, height: image.height, duration: 0 } }
    finally { image.close() }
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  try {
    const video = await waitForForeground(openVideo(file, controller.signal), {
      milliseconds: 30_000, message: '检查视频格式超时', signal: controller.signal,
      onLate: item => item.input.dispose(),
    })
    try { return { width: video.width, height: video.height, duration: video.duration } }
    finally { video.input.dispose() }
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
  try { link.click() }
  finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 30000) }
}

/** 对一个打开项目的全部素材和证据进行操作，使用同一份状态协调异步回包。 */
class ProjectSession {
  private state: ProjectView
  private index: ProjectResultIndex
  private readonly listeners = new Set<() => void>()
  private readonly pendingSaves = new Map<string, () => Promise<void>>()
  private controller = new AbortController()
  private engine?: RecognitionTask
  private stopQueue = false
  private operationCount = 0

  /** 使用当前发布词库渲染等待状态，加载完成后换成项目的实际版本。
   * @param {string} id 项目 ID。
   * @param {Catalog} catalog 发布时的词库。
   * @param {RefObject<HTMLCanvasElement|null>} canvas 实时预览画布。
   * @param {RefObject<HTMLElement|null>} stamp 当前素材帧信息显示位置。
   */
  constructor(private readonly id: string, catalog: Catalog, private readonly canvas: RefObject<HTMLCanvasElement | null>,
    private readonly stamp: RefObject<HTMLElement | null>) {
    this.index = new ProjectResultIndex(catalog)
    this.state = { catalog, assets: [], results: new Map(), savedAutomatic: new Set(), overrides: {}, settings: loadSettings(), pendingIds: new Set(),
      unsavedIds: new Set(), backedUpUnsaved: false, running: false, busy: '正在打开项目', error: '' }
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
    this.publish({ assets: this.state.assets.map(asset => asset.id === id ? { ...asset, ...change } : asset) })
  }

  /** 运行有用户可见状态的数据操作，多个独立写入均结束后放开导航。
   * @param {string} label 操作名称。
   * @param {Function} operation 存储或导出操作。
   * @returns {Promise<boolean>} 本次操作是否成功。
   */
  private async perform(label: string, operation: () => Promise<void>): Promise<boolean> {
    this.operationCount++
    this.publish({ busy: label, error: '' })
    try { await operation(); return true }
    catch (error) { this.publish({ error: error instanceof Error ? error.message : String(error) }); return false }
    finally { if (!--this.operationCount) this.publish({ busy: '' }) }
  }

  /** 恢复项目或在打开失败后重试。
   * @returns {Promise<boolean>} 是否读到持久化快照。
   */
  retryLoad = () => this.perform('正在打开项目', async () => {
    const signal = this.controller.signal
    const project = await db.loadProject(this.id)
    if (signal.aborted) return
    this.rebuild(project.catalog, project.assets)
    this.publish({ project: project.summary, catalog: project.catalog, overrides: project.overrides, assets: project.assets })
  })

  /** 在加载或移除某份旧证据后重建索引。
   * @param {Catalog} catalog 项目词库。
   * @param {db.LoadedAsset[]} assets 仍属于本项目的证据来源。
   * @returns {void} 保留全部人工覆盖。
   */
  private rebuild(catalog: Catalog, assets: db.LoadedAsset[]) {
    this.index = new ProjectResultIndex(catalog)
    const savedAutomatic = new Set<number>()
    for (const asset of assets) {
      const saved = asset.automaticIds && new Set(asset.automaticIds)
      saved?.forEach(id => savedAutomatic.add(id))
      for (const frame of asset.frames) this.index.add(asset.id, frame, asset.settings, saved)
    }
    this.publish({ results: this.index.snapshot(), savedAutomatic })
  }

  /** 挂载并读取项目。
   * @returns {Function} 卸载时停止调度和素材读取，工作线程返回的结果仍执行收尾。
   */
  mount = () => {
    this.controller = new AbortController()
    void this.retryLoad()
    return () => { this.controller.abort(); this.stop() }
  }

  /** 项目重命名即时落盘。
   * @param {string} name 新名称。
   * @returns {Promise<boolean>} 写入是否成功。
   */
  rename = (name: string) => this.perform('正在保存名称', async () => { this.accept(await db.renameProject(this.id, name)) })

  /** 查询卡片最终收集状态，以人工决定覆盖全部素材。
   * @param {number} id 图鉴 ID。
   * @returns {boolean} 当前收集状态。
   */
  isCollected = (id: number) => this.state.overrides[id] ?? (this.state.savedAutomatic.has(id) || this.state.results.get(id)?.autoCollected === true)

  /** 即时提交单项人工决定，保留同时返回的证据和其他卡片的编辑。
   * @param {number} id 图鉴 ID。
   * @param {boolean} value 收集决定。
   * @returns {Promise<void>} 写入成功或回滚本卡。
   */
  setCollected = async (id: number, value: boolean) => {
    if (!this.state.project || this.state.pendingIds.has(id)) return
    const previous = this.state.overrides[id]
    this.publish({ overrides: { ...this.state.overrides, [id]: value }, error: '', pendingIds: new Set([...this.state.pendingIds, id]) })
    try { this.accept(await db.setCollected(this.id, id, value)) }
    catch (error) {
      const overrides = { ...this.state.overrides }
      if (previous === undefined) delete overrides[id]
      else overrides[id] = previous
      this.publish({ overrides, error: '收集状态保存失败。' + String(error) })
    } finally {
      const pendingIds = new Set(this.state.pendingIds)
      pendingIds.delete(id)
      this.publish({ pendingIds })
    }
  }

  /** 保存新加入素材使用的参数，已有素材维持独立快照。
   * @param {TaskSettings} values 用户输入。
   * @returns {boolean} 是否通过校验并保存。
   */
  configure = (values: TaskSettings) => {
    try { saveSettings(values); this.publish({ settings: values, error: '' }); return true }
    catch (error) { this.publish({ error: String(error) }); return false }
  }

  /** 批量添加原件；单份文件出错时继续保存其余文件。
   * @param {File[]} files 视频和截图的选择结果。
   * @returns {Promise<boolean>} 批次是否完成入队。
   */
  addFiles = async (files: File[]) => {
    if (!files.length || !this.state.project) return false
    const settings = { ...this.state.settings }
    const signal = this.controller.signal
    return this.perform('正在添加素材', async () => {
      const errors: string[] = []
      for (const file of files) {
        if (signal.aborted) return
        const image = file.type.startsWith('image/') || (!file.type.startsWith('video/') && /\.(?:png|jpe?g|webp|avif|gif|bmp|heic|heif)$/i.test(file.name))
        const kind = image ? 'image' : 'video'
        try {
          const meta = await inspect(file, kind, signal)
          if (signal.aborted) return
          const asset = await db.addAsset(this.id, file, kind, meta, settings, modelVersion)
          this.publish({ assets: [...this.state.assets, { ...asset, frames: [], original: file }] })
        } catch (reason) { errors.push(file.name + '：' + String(reason)) }
      }
      if (signal.aborted) return
      this.accept(await db.getProjectSummary(this.id))
      void this.start()
      if (errors.length) throw new Error(errors.join('\n'))
    })
  }

  /** 将预览快照缩放至画布，同时更新对应的帧号和素材时间。
   * @param {DecodedFrame} source 当前解码帧。
   * @param {db.LoadedAsset} asset 来源素材。
   * @returns {void} 完成当前快照的绘制。
   */
  private draw(source: DecodedFrame, asset: db.LoadedAsset) {
    const canvas = this.canvas.current
    const stamp = this.stamp.current
    if (!canvas || !stamp) return
    const scale = Math.min(1, 480 / Math.max(source.frame.displayWidth, source.frame.displayHeight))
    const width = Math.max(1, Math.round(source.frame.displayWidth * scale))
    const height = Math.max(1, Math.round(source.frame.displayHeight * scale))
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    canvas.getContext('2d')?.drawImage(source.frame, 0, 0, width, height)
    stamp.textContent = asset.kind === 'image' ? '截图' : '第 ' + source.index + ' 帧 · ' + (source.timestampUs / 1e6).toFixed(3) + ' 秒'
  }

  /** 处理一份素材，按批独立落盘，并在完成、停止或失败时提交剩余证据。
   * @param {db.LoadedAsset} asset 已入库并具备原件的素材。
   * @returns {Promise<void>} 该素材的收尾结束。
   */
  private async recognize(asset: db.LoadedAsset) {
    const lease = crypto.randomUUID()
    this.publish({ activeId: asset.id, progress: undefined })
    this.accept(await db.saveAssetProgress(this.id, asset.id, 'running', 0, [], undefined, true, lease))
    let latest: DecodedFrame | undefined
    let lastDraw = -Infinity
    let previewTimer: number | undefined
    let animation: number | undefined
    /** 在浏览器准备绘制时只取最新一帧，队列里至多保留一个预览句柄。
     * @returns {void} 当前快照用完即释放。
     */
    const paint = () => {
      animation = undefined
      if (!latest) return
      try {
        this.draw(latest, asset)
        lastDraw = performance.now()
      } finally { latest.frame.close(); latest = undefined }
    }
    /** 取消待绘制的预览，并归还尚未绘制的句柄。
     * @returns {void} 后续素材不会显示这份素材的帧。
     */
    const clearPreview = () => {
      window.clearTimeout(previewTimer)
      if (animation !== undefined) cancelAnimationFrame(animation)
      previewTimer = animation = undefined
      latest?.frame.close()
      latest = undefined
    }
    const signal = this.controller.signal
    signal.addEventListener('abort', clearPreview, { once: true })
    let dirty = false
    let saved = 0
    let pending: Promise<void> | undefined
    let failedSave = ''
    // 在其他设备导入的并发数可能高于本机上限。
    const settings = { ...asset.settings, workers: Math.min(asset.settings.workers, maxWorkers()) }
    const task = new RecognitionTask(asset.id, asset.original!, this.state.catalog, settings, (progress, frame) => {
      if (frame) dirty = this.index.add(asset.id, frame, asset.settings) || dirty
      else if (progress.status !== this.state.progress?.status || progress.recovery !== this.state.progress?.recovery) {
        if (progress.status === 'pausing' || progress.status === 'paused' || progress.status === 'stopping') clearPreview()
        this.publish({ progress })
      }
    }, frame => {
      if (signal.aborted || document.hidden) return
      latest?.frame.close()
      latest = { ...frame, frame: frame.frame.clone() }
      if (previewTimer !== undefined || animation !== undefined) return
      const delay = Math.max(0, Math.ceil(200 - (performance.now() - lastDraw)))
      previewTimer = window.setTimeout(() => {
        previewTimer = undefined
        animation = requestAnimationFrame(paint)
      }, delay)
    }, asset.kind)
    this.engine = task
    this.updateAsset(asset.id, { status: 'running', automaticIds: undefined, frames: task.frames, frameCount: 0, error: undefined })
    /** 在 UI 节拍发布摘要。仅访问本次返回的帧。
     * @returns {void} 更新队列状态及新增证据。
     */
    const refresh = () => {
      this.publish(dirty ? { progress: task.progress, results: this.index.snapshot() } : { progress: task.progress })
      dirty = false
    }
    if (this.canvas.current) this.canvas.current.width = 0
    if (this.stamp.current) this.stamp.current.textContent = '等待首帧'
    let lastSave = performance.now()
    const timer = window.setInterval(() => {
      refresh()
      const elapsed = performance.now() - lastSave
      if (pending || failedSave || task.frames.length === saved || (task.frames.length - saved < 24 && elapsed < 3000)) return
      const batch = task.frames.slice(saved)
      pending = db.saveAssetProgress(this.id, asset.id, 'running', task.progress.elapsedMs, batch, undefined, false, lease)
        .then(summary => { saved += batch.length; lastSave = performance.now(); this.accept(summary) })
        .catch(error => { failedSave = String(error); task.stop() })
        .finally(() => { pending = undefined })
    }, 350)
    try {
      if (this.stopQueue || this.controller.signal.aborted) task.stop()
      const final = await task.run()
      window.clearInterval(timer)
      await pending
      refresh()
      const status = failedSave ? 'error' : final.status === 'finished' ? 'finished' : final.status === 'stopped' ? 'stopped' : 'error'
      const error = failedSave || final.error
      this.updateAsset(asset.id, { status, elapsedMs: final.elapsedMs, error, frameCount: task.frames.length })
      /** 提交尚未确认成功的剩余证据，重复提交同一帧由数据库去重。
       * @returns {Promise<void>} 数据库与当前素材结果一致。
       */
      const finish = async () => {
        this.accept(await db.saveAssetProgress(this.id, asset.id, status, final.elapsedMs, task.frames.slice(saved), error, false, lease))
      }
      try { await finish() }
      catch (reason) {
        this.pendingSaves.set(asset.id, finish)
        this.publish({ unsavedIds: new Set(this.pendingSaves.keys()), backedUpUnsaved: false })
        throw new Error('保存素材结果失败，可重试保存或导出项目备份。' + String(reason))
      }
    } finally {
      window.clearInterval(timer)
      clearPreview()
      signal.removeEventListener('abort', clearPreview)
      this.engine = undefined
    }
  }

  /** 依次处理有原件的排队素材，单份 OCR 失败仍可处理下一份。
   * @returns {Promise<void>} 队列已完成或用户停止。
   */
  start = async () => {
    if (this.state.running || this.controller.signal.aborted || this.pendingSaves.size) return
    this.stopQueue = false
    this.publish({ running: true })
    try {
      while (!this.stopQueue && !this.controller.signal.aborted) {
        const next = this.state.assets.find(asset => asset.status === 'queued' && asset.original)
        if (!next) break
        await this.recognize(next)
      }
    } catch (error) { this.publish({ error: String(error) }) }
    finally { this.publish({ activeId: undefined, progress: undefined, running: false }) }
  }

  /** 暂停当前素材，等待在途帧。
   * @returns {void} 调度器负责释放状态。
   */
  pause = () => this.engine?.pause()
  /** 从本次暂停的帧继续。
   * @returns {void} 无活动任务时直接返回。
   */
  resume = () => this.engine?.resume()
  /** 停止本素材并挂起尚未执行的队列。
   * @returns {void} 识别返回前仍显示收尾状态。
   */
  stop = () => { this.stopQueue = true; this.engine?.stop() }

  /** 重试写入上次失败的尾帧及终态。
   * @param {string} id 素材 ID。
   * @returns {Promise<boolean>} 是否完成持久化。
   */
  retrySave = (id: string) => this.perform('正在保存识别结果', async () => {
    await this.pendingSaves.get(id)?.()
    this.pendingSaves.delete(id)
    this.publish({ unsavedIds: new Set(this.pendingSaves.keys()) })
  })

  /** 重新识别异常或中断的素材，仅替换该素材的证据。
   * @param {string} id 素材 ID。
   * @returns {Promise<boolean>} 是否已重新入队。
   */
  retryAsset = (id: string) => this.perform('正在重新排队', async () => {
    const asset = this.state.assets.find(item => item.id === id)
    if (!asset?.original || this.state.running || this.pendingSaves.has(id)) throw new Error('请等待当前队列和保存完成后重试')
    this.accept(await db.resetAsset(this.id, id))
    this.updateAsset(id, { automaticIds: undefined, evidenceCleared: undefined, frames: [], frameCount: 0, status: 'queued', error: undefined, elapsedMs: 0 })
    this.rebuild(this.state.catalog, this.state.assets)
    void this.start()
  })

  /** 将导入备份缺少的原件重新关联到指定素材。
   * @param {string} id 素材 ID。
   * @param {File} file 本地选择的对应视频或截图。
   * @returns {Promise<boolean>} 是否通过内容校验。
   */
  relink = (id: string, file: File) => this.perform('正在关联原件', async () => {
    this.accept(await db.relinkAsset(this.id, id, file))
    this.updateAsset(id, { original: file })
  })

  /** 下载项目备份或由六类图鉴组成的收集清单。
   * @param {boolean} full 是否导出所有素材的证据和项目记录。
   * @returns {Promise<boolean>} 是否发起下载。
   */
  writeExport = (full: boolean) => this.perform('正在导出', async () => {
    if (this.state.running || this.state.pendingIds.size) throw new Error('请等待识别和收集状态保存后导出')
    const { project, catalog } = this.state
    if (!project) throw new Error('项目尚未打开')
    const pending = this.state.assets.filter(asset => this.pendingSaves.has(asset.id))
    let blob: Blob
    if (full) {
      blob = await db.exportProject(this.id, pending.map(asset => ({ ...asset, original: undefined })))
    } else if (pending.length) {
      const entries = catalog.items.map(item => ({ itemId: item.id, lit: this.isCollected(item.id) }))
      blob = new Blob([JSON.stringify(exportLit(entries, catalog))], { type: 'application/json' })
    } else blob = await db.exportCollected(this.id)
    download(blob, project.name + (full ? '-项目备份.json' : '-收集图鉴.json'))
    if (full && pending.length) this.publish({ backedUpUnsaved: true })
  })
}

/** 在路由生命周期内订阅一个项目。
 * @param {{id:string,catalog:Catalog}} props 项目 ID 和初始化的公开词库。
 * @returns {object} 项目视图、预览和队列控制。
 */
export function useRecognitionSession({ id, catalog }: { id: string; catalog: Catalog }) {
  const previewCanvas = useRef<HTMLCanvasElement>(null)
  const previewStamp = useRef<HTMLSpanElement>(null)
  const session = useMemo(() => new ProjectSession(id, catalog, previewCanvas, previewStamp), [id, catalog])
  const state = useSyncExternalStore(session.subscribe, session.snapshot)
  useEffect(session.mount, [session])
  return { ...state, previewCanvas, previewStamp, rename: session.rename, isCollected: session.isCollected, setCollected: session.setCollected,
    addFiles: session.addFiles, start: session.start, stop: session.stop, pause: session.pause, resume: session.resume, relink: session.relink,
    configure: session.configure, retryAsset: session.retryAsset, retryLoad: session.retryLoad, retrySave: session.retrySave, writeExport: session.writeExport }
}
