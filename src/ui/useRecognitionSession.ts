/** 协调录屏识别、历史入库和页面草稿的生命周期。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Catalog } from '../catalog'
import { exportBackup, exportSavedBackup, importBackup, loadTask, relinkVideo, saveEdits, saveTask, type HistoryTask, type TaskSummary, type VideoMeta } from '../history'
import { modelVersion } from '../models'
import { applyEdit, ResultAccumulator, exportLit, type Edits } from '../tasks/results'
import { RecognitionTask, type TaskProgress } from '../tasks/scheduler'
import { loadSettings, saveSettings, type TaskSettings, type Thresholds } from '../tasks/settings'
import { waitForForeground } from '../tasks/watchdog'
import { openVideo, type DecodedFrame } from '../video'
import type { RecognitionPageProps } from './Workspace'

/** 当前录屏或历史任务的独立数据上下文。 */
interface Session {
  /** 此次任务绑定的词库。 */
  catalog: Catalog
  /** 录屏信息，导入后仍可展示。 */
  meta: VideoMeta
  /** 当前可用于帧回看的本地原片。 */
  video?: Blob
  /** 已停止的识别快照，包含上次保存的修正。 */
  task?: HistoryTask
  /** 入库成功后获得的版本与摘要。 */
  summary?: TaskSummary
}

/** 用户已在页面中确认、尚未持久化的修改。 */
interface Draft {
  /** 修改后的关联和点亮值。 */
  edits: Edits
  /** 结果分类阈值。 */
  thresholds: Thresholds
}

/** 触发浏览器下载并在下载开始后释放临时 URL。
 * @param {Blob} blob 用于下载的文件。
 * @param {string} name 展示在下载列表里的文件名。
 * @returns {void} 下载交由浏览器管理。
 */
function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  try { link.click() } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 30000)
  }
}

/** 管理同一页面的新建识别及历史恢复，并将离开保护登记到工作台。
 * @param {RecognitionPageProps} props 已初始化的路由、词库及导航接口。
 * @returns {object} 渲染识别工作台所需的数据与操作。
 */
export function useRecognitionSession({ catalog, id, replaceTask, setGuard, guarded }: RecognitionPageProps) {
  const [session, setSession] = useState<Session>()
  const [defaults, setDefaults] = useState(loadSettings)
  const [draft, setDraft] = useState<Draft>()
  const [progress, setProgress] = useState<TaskProgress>()
  const [publishedFrames, setPublishedFrames] = useState(0)
  const liveIndex = useRef<ResultAccumulator | null>(null)
  const currentDraft = useRef<Draft | undefined>(undefined)
  const previewCanvas = useRef<HTMLCanvasElement>(null)
  const previewStamp = useRef<HTMLSpanElement>(null)
  const [busy, setBusy] = useState(id ? '正在读取历史任务' : '')
  const [error, setError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const engine = useRef<RecognitionTask | null>(null)
  const videoCheck = useRef<AbortController | null>(null)
  const localRoute = useRef<string | null | undefined>(undefined)
  const task = session?.task
  const activeCatalog = session?.catalog ?? catalog
  const settings = task?.settings ?? engine.current?.settings ?? defaults
  const thresholds = draft?.thresholds ?? task?.thresholds ?? settings
  const edits = draft?.edits ?? task?.edits
  const live = liveIndex.current
  const index = useMemo(() => {
    if (live) return live
    const next = new ResultAccumulator(activeCatalog, { high: thresholds.high, low: thresholds.low })
    for (const frame of task?.frames ?? []) next.add(frame)
    return next
  }, [live, activeCatalog, task?.frames, thresholds.high, thresholds.low])
  const cards = useMemo(() => index.snapshot(edits), [index, edits, publishedFrames])
  const dirty = useMemo(() => !!draft && (!task || task.thresholds.low !== draft.thresholds.low
    || task.thresholds.high !== draft.thresholds.high || JSON.stringify(task.edits) !== JSON.stringify(draft.edits)), [task, draft])
  const running = !!engine.current
  const locked = !!busy || running
  const canEdit = !busy && (!!task || (running && ['running', 'pausing', 'paused'].includes(progress?.status ?? '')))

  /** 同步保存最新草稿，保证事件回调和异步保存都能识别其版本。
   * @param {Draft|undefined} changes 新草稿或已清空状态。
   * @returns {void} 同时刷新界面。
   */
  function changeDraft(changes?: Draft): void {
    currentDraft.current = changes
    setDraft(changes)
  }

  /** 清除帧预览占用的画布存储及对应时间标签。
   * @returns {void} 释放本任务最后一次分发的缩略图。
   */
  function clearPreview(): void {
    if (previewCanvas.current) previewCanvas.current.width = 0
    if (previewStamp.current) previewStamp.current.textContent = ''
  }

  /** 替换整份上下文，同时清理仅属于上一个任务的进度与草稿。
   * @param {Session} next 新录屏或历史任务；空值表示返回等待文件状态。
   * @returns {void} 使下一次渲染使用新的结果。
   */
  function switchSession(next?: Session): void {
    setSession(next)
    changeDraft()
    liveIndex.current = null
    setPublishedFrames(0)
    clearPreview()
    setProgress(undefined)
    setError('')
  }

  // 在本页完成导入或入库时已经持有完整数据，只同步地址；外部路由需要实际加载。
  useEffect(() => {
    if (localRoute.current === id) return
    let active = true
    localRoute.current = null
    switchSession()
    if (!id) {
      localRoute.current = undefined
      setBusy('')
      return
    }
    setBusy('正在读取历史任务')
    loadTask(id).then(loaded => {
      if (!active) return
      switchSession({ ...loaded, meta: loaded.task.videoMeta })
      localRoute.current = id
    }).catch(reason => { if (active) setError(String(reason)) })
      .finally(() => { if (active) setBusy('') })
    return () => { active = false }
  }, [id, loadAttempt])

  useEffect(() => () => {
    videoCheck.current?.abort()
    const current = engine.current
    engine.current = null
    current?.stop()
    liveIndex.current = null
    clearPreview()
  }, [])

  /** 保存当前任务的修改或首次创建完整历史，失败时把草稿保留在页面。
   * @param {Session} source 要写入的任务上下文。
   * @param {Draft} changes 用户已经确认的页面修改。
   * @returns {Promise<void>} 全部数据已提交，失败时抛出数据库错误。
   */
  async function persist(source: Session, changes?: Draft): Promise<void> {
    if (!source.task) return
    const snapshot = changes ? { ...source.task, ...changes } : source.task
    setBusy('正在保存至历史记录')
    setError('')
    try {
      const summary = source.summary
        ? await saveEdits(snapshot.id, snapshot.edits, snapshot.thresholds, source.summary.revision)
        : await saveTask(snapshot, source.video)
      const saved = { ...snapshot, videoMeta: summary.videoMeta }
      setSession({ ...source, task: saved, meta: summary.videoMeta, summary })
      // 自动入库仅保存原始结果；人工保存仅清除本次真正写入的那份草稿。
      if (changes && currentDraft.current === changes) changeDraft()
      localRoute.current = summary.id
      replaceTask(summary.id)
    } catch (reason) {
      setError('保存失败，可导出备份或重试。' + String(reason))
      throw reason
    } finally { setBusy('') }
  }

  useLayoutEffect(() => {
    setGuard({
      blocked: running ? '请先停止识别，再离开当前任务。' : busy || undefined,
      dirty: dirty || (!!task && !session?.summary && (task.frames.length > 0 || task.status === 'finished')),
      save: async () => { if (session) await persist(session, draft) },
    })
    return () => setGuard(null)
  })

  /** 接收用户所选文件，在校验通过后才替换已打开的任务。
   * @param {File} file 本地选中的视频或备份。
   * @param {'video'|'backup'|'relink'} kind 本次文件选择的用途。
   * @returns {Promise<void>} 状态已切换或显示错误，原任务可在失败时继续编辑。
   */
  async function readFile(file: File, kind: 'video' | 'backup' | 'relink'): Promise<void> {
    setError('')
    setBusy({ video: '正在检查视频格式', backup: '正在导入完整备份', relink: '正在核验原视频' }[kind])
    try {
      if (kind === 'relink') {
        if (!session?.summary) return
        const summary = await relinkVideo(session.summary.id, file, session.summary.revision)
        setSession({ ...session, video: file, meta: summary.videoMeta, summary, task: { ...session.task!, videoMeta: summary.videoMeta } })
        return
      }
      if (kind === 'backup') {
        const summary = await importBackup(file)
        const loaded = await loadTask(summary.id)
        switchSession({ ...loaded, meta: loaded.task.videoMeta })
        localRoute.current = summary.id
        replaceTask(summary.id)
        return
      }
      const controller = new AbortController()
      videoCheck.current?.abort()
      videoCheck.current = controller
      try {
        const video = await waitForForeground(openVideo(file, controller.signal), {
          milliseconds: 30_000, signal: controller.signal, message: '检查视频格式超时，请重试或选择其他视频。',
          onLate: opened => opened.input.dispose(),
        })
        const { width, height, duration } = video
        video.input.dispose()
        switchSession({ catalog, video: file, meta: { name: file.name, type: file.type, size: file.size, width, height, duration } })
        localRoute.current = undefined
        replaceTask()
      } finally {
        controller.abort()
        if (videoCheck.current === controller) videoCheck.current = null
      }
    } catch (reason) { setError(String(reason)) }
    finally { setBusy('') }
  }

  /** 先保护当前未保存结果，再执行所选文件的操作。
   * @param {File | undefined} file 用户在系统对话框中选中的文件。
   * @param {'video'|'backup'|'relink'} kind 文件入口类型。
   * @returns {void} 取消文件选择时保持当前页面。
   */
  function choose(file: File | undefined, kind: 'video' | 'backup' | 'relink'): void {
    if (!file || locked) return
    if (kind === 'relink') void readFile(file, kind)
    else guarded(() => { void readFile(file, kind) })
  }

  /** 创建新的调度器，定时刷新实时结果并在全部帧完成后入库。
   * @returns {Promise<void>} 运行结束后保留完整或部分结果。
   */
  async function start(): Promise<void> {
    if (locked || engine.current || !session?.video || task || id) return
    setError('')
    const createdAt = Date.now()
    const snapshot = { ...defaults }
    const aggregate = new ResultAccumulator(catalog, snapshot)
    liveIndex.current = aggregate
    let lastPreview = -Infinity
    /** 只在原帧转移前同步绘制缩小的预览，并在同一回调更新其帧号和时间。
     * @param {DecodedFrame} source 当前将被分发给 Worker 的帧。
     * @returns {void} 页面不持有原始视频帧。
     */
    function drawPreview(source: DecodedFrame): void {
      const canvas = previewCanvas.current
      const stamp = previewStamp.current
      const now = performance.now()
      if (!canvas || !stamp || now - lastPreview < 150) return
      const scale = Math.min(1, 480 / Math.max(source.frame.displayWidth, source.frame.displayHeight))
      const width = Math.max(1, Math.round(source.frame.displayWidth * scale))
      const height = Math.max(1, Math.round(source.frame.displayHeight * scale))
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== height) canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) return
      context.drawImage(source.frame, 0, 0, width, height)
      stamp.textContent = '第 ' + source.index + ' 帧 · 视频 ' + (source.timestampUs / 1e6).toFixed(3) + ' 秒'
      lastPreview = now
    }
    const current = new RecognitionTask(crypto.randomUUID(), session.video, catalog, snapshot, (value, frame) => {
      if (engine.current !== current) return
      if (frame) aggregate.add(frame)
      else setProgress(value)
    }, drawPreview)
    engine.current = current
    setProgress(current.progress)
    // 新帧已经加入索引，节拍只发布计数和轻量卡片摘要。
    const timer = window.setInterval(() => {
      if (engine.current !== current) return
      setProgress(current.progress)
      setPublishedFrames(current.frames.length)
    }, 450)
    try {
      const finished: TaskProgress = await current.run().catch(reason => ({ ...current.progress, status: 'error', error: String(reason) }))
      if (engine.current !== current) return
      const status = finished.status === 'finished' ? 'finished' : finished.status === 'stopped' ? 'stopped' : 'error'
      const completed: HistoryTask = { id: current.id, createdAt, status, catalogSha: catalog.sha, modelVersion,
        elapsedMs: finished.elapsedMs, videoMeta: session.meta, settings: snapshot,
        thresholds: { high: snapshot.high, low: snapshot.low }, edits: {}, frames: current.frames }
      const source = { ...session, task: completed }
      engine.current = null
      setSession(source)
      setProgress(finished)
      setPublishedFrames(current.frames.length)
      if (finished.error) setError(finished.error)
      if (status === 'finished') await persist(source).catch(() => { /* 保留内存结果和草稿供重试。 */ })
    } finally {
      window.clearInterval(timer)
      if (engine.current === current) engine.current = null
      clearPreview()
    }
  }

  /** 应用新任务全局设置，或为现有结果建立新的分类阈值草稿。
   * @param {TaskSettings} values 已通过弹窗校验的设置。
   * @returns {boolean} 是否已应用，可以关闭弹窗。
   */
  function configure(values: TaskSettings): boolean {
    if (locked) return false
    try {
      if (task) {
        if (thresholds.high !== values.high || thresholds.low !== values.low) liveIndex.current = null
        changeDraft({ edits: currentDraft.current?.edits ?? task.edits, thresholds: { high: values.high, low: values.low } })
      }
      else { saveSettings(values); setDefaults(values) }
      setError('')
      return true
    } catch (reason) { setError(String(reason)); return false }
  }

  /** 将详情中的修改应用于合并条目的全部原始来源。
   * @param {string[]} keys 参与当前卡片的证据来源键。
   * @param {number | null} itemId 用户确认的图鉴 ID 或排除结果。
   * @param {boolean} lit 最终点亮状态。
   * @returns {void} 仅更新页面草稿。
   */
  function edit(keys: string[], itemId: number | null, lit: boolean): void {
    if (!canEdit) return
    const previous = currentDraft.current
    changeDraft({ edits: applyEdit(previous?.edits ?? task?.edits ?? {}, keys, itemId, lit),
      thresholds: previous?.thresholds ?? { high: thresholds.high, low: thresholds.low } })
  }

  /** 使用当前草稿生成可下载的数据。
   * @param {boolean} full 是否导出含原始证据的完整备份。
   * @returns {Promise<void>} 下载已发起或页面显示导出错误。
   */
  async function writeExport(full: boolean): Promise<void> {
    if (locked || !task) return
    setBusy('正在生成导出文件')
    setError('')
    try {
      let blob: Blob
      if (!full) blob = new Blob([JSON.stringify(exportLit(cards, activeCatalog), null, 2)], { type: 'application/json' })
      else if (session?.summary) {
        try { blob = await exportSavedBackup(task.id, edits ?? {}, thresholds) }
        catch { blob = await exportBackup({ ...task, edits: edits ?? {}, thresholds }, activeCatalog) }
      } else blob = await exportBackup({ ...task, edits: edits ?? {}, thresholds }, activeCatalog)
      const prefix = task.videoMeta.name.replace(/\.[^.]+$/, '') || '图鉴'
      download(blob, prefix + (full ? '-完整备份.json' : '-点亮图鉴.json'))
    } catch (reason) { setError(String(reason)) }
    finally { setBusy('') }
  }

  return { session, task, activeCatalog, cards, dirty, settings, thresholds, progress, busy, error, locked, running, canEdit, engine, previewCanvas, previewStamp,
    start, configure, choose, edit, writeExport, retry: () => setLoadAttempt(n => n + 1),
    save: () => session && persist(session, draft).catch(() => { /* persist 已展示错误，保留草稿。 */ }) }
}
