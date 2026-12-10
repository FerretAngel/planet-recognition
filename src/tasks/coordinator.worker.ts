/** 在路由以外串行领取素材、分配 OCR 线程，并在同一线程写入进度。 */
import { executeData } from '../projects/database'
import type {
  AssetStatus,
  DataRequest,
  LoadedJob,
  ProgressReceipt,
  ProjectSummary,
  QueuedJob,
  QueueUpdate,
} from '../projects/types'
import type { FrameEvidence } from '../recognition/types'
import type { BackgroundState, ProjectEvent, Request, Response, WorkerActivity } from './background-types'
import { RecognitionTask } from './scheduler'
import { maxWorkers } from './settings'

/** 任务最后一次保存失败时保留的增量，可在释放空间后重试。 */
interface Checkpoint {
  /** 对应的素材和项目。 */
  job: QueuedJob
  /** 含本次领取凭证、终态以及尚未写入的证据。 */
  write: Extract<DataRequest, { op: 'progress' }>
  /** 可用于备份的已识别证据。 */
  frames: FrameEvidence[]
  /** 上一次保存失败的原因。 */
  error: string
}
let active:
  | {
      job: QueuedJob
      task: RecognitionTask
      lease: string
      priorMs: number
      saved: number
      pausing?: boolean
      finished: Promise<void>
    }
  | undefined
// 领取事务完成前也可收到来自另一个标签页的暂停或停止。
let claiming: { lease: string; interrupt?: 'paused' | 'stopped' } | undefined
let budget = 1
let queued = 0
let pumping = false
let requested = false
let enabled = false
let updating = false
const inFlight = new Set<Promise<void>>()
let failure: string | undefined
let watching: string | undefined
let visible = true
let lastPublishedAsset: string | undefined
let waitingProject: string | undefined
const projectNames = new Map<string, string>()
const operations = new Map<number, { kind: WorkerActivity['kind']; projectId?: string }>()
const pendingSaves = new Map<string, Checkpoint>()

// 在后台同样接收另一标签页的中断指令，只有视图通知受可见性限制。
const changes =
  typeof BroadcastChannel === 'function' ? new BroadcastChannel('planet:project-tasks') : undefined
if (changes)
  changes.onmessage = ({
    data,
  }: MessageEvent<{ projectId: string; summary: ProjectSummary; update?: QueueUpdate }>) => {
    if (data.update) applyControl(data.update)
    else if (visible) {
      send({ type: 'summary', summary: data.summary })
      emit(data.projectId, { type: 'refresh' })
    }
  }

/** 用事务返回的运行凭证中断对应的执行者，并一次发布整批状态。
 * @param {QueueUpdate} update 已经持久化的队列变更。
 * @returns {void} 已返回的帧交由原执行者收尾。
 */
function applyControl(update: QueueUpdate): void {
  if (update.status !== 'queued') {
    if (claiming && update.interrupts.includes(claiming.lease)) claiming.interrupt = update.status
    if (active && update.interrupts.includes(active.lease)) {
      active.pausing = update.status === 'paused'
      active.task.stop()
    }
  }
  if (visible) send({ type: 'summary', summary: update.summary })
  emit(update.summary.id, { type: 'queue', update })
}

/** 发送类型化的后台任务消息。 */
function send(message: Response) {
  self.postMessage(message)
}

/** 推送当前真实工作槽位；空闲的常驻调度器不触发悬浮按钮。 */
function publish() {
  if (!visible && lastPublishedAsset === active?.job.assetId) return
  lastPublishedAsset = active?.job.assetId
  const workers: BackgroundState['workers'] = []
  let current: BackgroundState['active']
  if (active) {
    const { job, task, priorMs } = active
    const progress = { ...task.progress, elapsedMs: task.progress.elapsedMs + priorMs }
    if (active.pausing && progress.status === 'stopping') progress.status = 'pausing'
    current = {
      projectId: job.projectId,
      assetId: job.assetId,
      name: job.name,
      lease: active.lease,
      progress,
    }
    const project = projectNames.get(job.projectId)
    const status = progress.recovery
      ? '恢复中'
      : progress.status === 'initializing'
        ? '准备中'
        : progress.status === 'stopping' || progress.status === 'pausing'
          ? '保存中'
          : '运行中'
    if (!task.inline) workers.push({ id: 0, kind: 'schedule', project, status })
    for (const slot of task.workerStates)
      workers.push({
        id: task.inline ? 0 : slot.number,
        kind: 'ocr',
        provider: slot.provider,
        project,
        status: slot.status,
      })
  } else if (queued) {
    workers.push({ id: 0, kind: 'schedule', project: waitingProject, status: '排队中' })
  }
  const operation = [...operations.values()].at(-1)
  if (operation)
    workers[0] = {
      id: 0,
      kind: operation.kind,
      project: operation.projectId && projectNames.get(operation.projectId),
      status: '运行中',
    }
  send({ type: 'state', state: { workers, queued, active: current, error: failure } })
}

/** 限定项目订阅，避免在其他路由积压逐帧消息。 */
function emit(projectId: string, event: ProjectEvent) {
  if (visible && watching === projectId) send({ type: 'project', projectId, event })
}

/** 发布已提交的素材状态与项目统计。 */
function saved(
  job: QueuedJob,
  summary: ProjectSummary,
  status: AssetStatus,
  elapsedMs: number,
  error?: string,
) {
  if (visible) send({ type: 'summary', summary })
  if (status !== 'running') changes?.postMessage({ projectId: job.projectId, summary })
  emit(job.projectId, { type: 'saved', assetId: job.assetId, summary, status, elapsedMs, error })
}

/** 在持有浏览器素材锁期间领取、按批保存并完成一次识别。
 * @param {QueuedJob} job 数据库按创建顺序给出的候选。
 */
async function recognize(job: QueuedJob) {
  const { projectId: id, assetId } = job
  const { asset, catalog } = await executeData<LoadedJob>({ op: 'job', id, assetId })
  if (updating || !asset.original || !['queued', 'running'].includes(asset.status)) return
  const lease = crypto.randomUUID()
  const pendingClaim: NonNullable<typeof claiming> = { lease }
  claiming = pendingClaim
  const claim = await executeData<ProgressReceipt | null>({
    op: 'progress',
    id,
    assetId,
    lease,
    claim: true,
    reportStatus: true,
    recover: asset.status === 'running',
    status: 'running',
    frames: [],
    elapsedMs: asset.elapsedMs,
  }).finally(() => {
    claiming = undefined
  })
  if (!claim) return
  projectNames.set(id, claim.summary.name)
  saved(job, claim.summary, claim.status, asset.elapsedMs)
  let persisted = 0
  let lastSave = performance.now()
  let saving: Promise<void> | undefined
  let saveError: string | undefined
  const settings = { ...asset.settings, workers: budget }
  const task = new RecognitionTask(
    assetId,
    asset.original,
    catalog,
    settings,
    (_progress, frame) => {
      if (frame) {
        emit(id, { type: 'frame', assetId, frame })
        if (task.frames.length - persisted >= 24 || performance.now() - lastSave >= 3000) checkpoint()
      }
      publish()
    },
    undefined,
    asset.kind,
    { completed: asset.frames.map((f) => f.index) },
  )
  /** 每次只写一个批次，事务成功后才前移已提交的位置。 */
  function checkpoint() {
    if (saving || saveError || persisted === task.frames.length) return
    const batch = task.frames.slice(persisted)
    const elapsedMs = task.progress.elapsedMs + asset.elapsedMs
    saving = executeData<ProgressReceipt>({
      op: 'progress',
      id,
      assetId,
      lease,
      claim: false,
      reportStatus: true,
      status: 'running',
      frames: batch,
      elapsedMs,
    })
      .then(({ summary, status }) => {
        persisted += batch.length
        if (active) active.saved = persisted
        lastSave = performance.now()
        saved(job, summary, status, elapsedMs)
      })
      .catch((error) => {
        saveError = String(error)
        task.stop()
      })
      .finally(() => {
        saving = undefined
      })
  }
  let settled!: () => void
  const finished = new Promise<void>((resolve) => {
    settled = resolve
  })
  active = {
    job,
    task,
    lease,
    priorMs: asset.elapsedMs,
    saved: 0,
    pausing: pendingClaim.interrupt === 'paused',
    finished,
  }
  if (updating || pendingClaim.interrupt) task.stop()
  publish()
  try {
    const timer = self.setInterval(checkpoint, 3000)
    const final = await task.run().finally(() => self.clearInterval(timer))
    await saving
    const status: AssetStatus =
      saveError || final.status === 'error'
        ? 'error'
        : final.status === 'finished'
          ? 'finished'
          : updating
            ? 'running'
            : 'stopped'
    const write = {
      op: 'progress' as const,
      id,
      assetId,
      lease,
      claim: false,
      reportStatus: true,
      status,
      elapsedMs: asset.elapsedMs + final.elapsedMs,
      frames: task.frames.slice(persisted),
      error: saveError || final.error,
    }
    try {
      const receipt = await executeData<ProgressReceipt>(write)
      saved(job, receipt.summary, receipt.status, write.elapsedMs, write.error)
    } catch (error) {
      const frames = [...asset.frames, ...task.frames]
      const message = String(error)
      pendingSaves.set(assetId, { job, write, frames, error: message })
      emit(id, { type: 'unsaved', assetId, frames, error: message })
    }
  } finally {
    active = undefined
    settled()
    publish()
  }
}

/** 合并重复唤醒，每次领取时重新查询数据库，以覆盖排队期间的暂停或删除。 */
async function pump() {
  requested = true
  if (!enabled || updating) return
  if (pumping) {
    if (active) {
      const current = active
      const queue = await executeData<QueuedJob[]>({ op: 'queue' }).catch(() => undefined)
      if (current === active && queue) {
        queued = queue.filter(
          (job) => job.assetId !== current.job.assetId && !pendingSaves.has(job.assetId),
        ).length
        publish()
      }
    }
    return
  }
  pumping = true
  try {
    do {
      requested = false
      const jobs = (await executeData<QueuedJob[]>({ op: 'queue' })).filter(
        (job) => !pendingSaves.has(job.assetId),
      )
      waitingProject = jobs[0]?.projectName
      queued = jobs.length
      publish()
      const job = jobs[0]
      if (!job) continue
      // Web Lock 随标签页终止而释放，数据库凭证防止旧执行者的迟到回包覆盖恢复结果。
      await navigator.locks.request('planet:asset:' + job.projectId + ':' + job.assetId, async () => {
        const available = await executeData<QueuedJob[]>({ op: 'queue' })
        if (!available.some((next) => next.assetId === job.assetId && next.projectId === job.projectId))
          return
        queued = Math.max(0, available.length - 1)
        if (updating) return
        const work = recognize(job)
        inFlight.add(work)
        try {
          await work
        } finally {
          inFlight.delete(work)
        }
      })
      requested = true
    } while (requested && !updating)
  } catch (error) {
    failure = String(error)
    queued = 0
    publish()
  } finally {
    pumping = false
  }
}

/** 当前对用户可见的数据操作名称。 */
const operationNames: Partial<Record<DataRequest['op'], string>> = {
  add: '保存原始素材',
  relink: '校验并关联原件',
  import: '导入手账',
  previewImport: '读取手账',
  export: '导出手账',
  cleanup: '清理项目空间',
  delete: '删除项目',
}

/** 在工作线程实际验证所需能力和推理后端。
 * @param {number} id 初始化进度关联编号。
 */
async function initialize(id: number) {
  if (
    typeof VideoDecoder === 'undefined' ||
    typeof VideoFrame === 'undefined' ||
    typeof OffscreenCanvas === 'undefined' ||
    !navigator.locks
  ) {
    throw Object.assign(new Error('后台线程需要支持视频解码、帧图像处理和跨标签页任务锁。'), {
      incompatible: true,
    })
  }
  const [{ loadModels }, { createOcrSessions }] = await Promise.all([
    import('../models'),
    import('../runtime'),
  ])
  const models = await loadModels(({ message, completed, total }) =>
    send({ type: 'step', id, message: message + '（' + completed + '/' + total + '）' }),
  )
  send({ type: 'step', id, message: '正在验证文字检测与识别模型' })
  try {
    const sessions = await createOcrSessions(models)
    await sessions.release()
  } catch (error) {
    throw Object.assign(new Error(String(error)), { incompatible: !(error instanceof TypeError) })
  }
}

/** 响应页面命令，独立处理读写、暂停、更新和路由订阅。
 * @param {Request & {id:number}} data 带请求编号的页面命令。
 * @returns {Promise<void>} 处理完毕，已回复需要回执的请求。
 */
async function handle(data: Request & { id: number }) {
  const id = data.id
  let result: unknown
  try {
    switch (data.type) {
      case 'prepareUpdate':
        updating = true
        active?.task.stop()
        await Promise.all([...inFlight])
        if (pendingSaves.size) throw new Error('有识别结果尚未保存。请先在项目中重试保存，再更新。')
        break
      case 'resumeAfterUpdate':
        updating = false
        if (enabled) void pump()
        break
      case 'initialize':
        await initialize(id)
        break
      case 'abandon': {
        // 整个调度线程两次无响应后，只允许结束原领取者的任务。
        await navigator.locks.request(
          'planet:asset:' + data.projectId + ':' + data.assetId,
          { ifAvailable: true },
          async (lock) => {
            if (!lock) return
            const { asset } = await executeData<LoadedJob>({
              op: 'job',
              id: data.projectId,
              assetId: data.assetId,
            })
            if (asset.status !== 'running') return
            const summary = await executeData<ProjectSummary>({
              op: 'progress',
              id: data.projectId,
              assetId: data.assetId,
              lease: data.lease,
              claim: false,
              status: 'error',
              frames: [],
              elapsedMs: asset.elapsedMs,
              error: data.error,
            })
            saved(
              { projectId: data.projectId, assetId: asset.id, name: asset.name, createdAt: asset.createdAt },
              summary,
              'error',
              asset.elapsedMs,
              data.error,
            )
          },
        )
        break
      }
      case 'budget':
        if (Number.isInteger(data.limit)) {
          const max = maxWorkers()
          budget = Math.max(1, Math.min(data.limit, max))
          active?.task.setWorkerLimit(budget)
        }
        return
      case 'watch': {
        const restored = data.visible && !visible && watching === data.projectId
        const changed = data.projectId !== watching
        watching = data.projectId
        visible = data.visible
        if ((changed || restored) && watching) {
          if (restored) emit(watching, { type: 'refresh' })
          if (active?.job.projectId === watching)
            for (const frame of active.task.frames.slice(active.saved)) {
              emit(watching, { type: 'frame', assetId: active.job.assetId, frame })
            }
          for (const pending of pendingSaves.values())
            if (pending.job.projectId === watching) {
              emit(watching, {
                type: 'unsaved',
                assetId: pending.job.assetId,
                frames: pending.frames,
                error: pending.error,
              })
            }
        }
        if (restored) publish()
        return
      }
      case 'foreground':
        active?.task.foreground()
        publish()
        return
      case 'ping':
        break
      case 'data': {
        const name = operationNames[data.action.op]
        if (name) {
          const projectId = 'id' in data.action ? data.action.id : undefined
          const kind = ['import', 'export', 'previewImport'].includes(data.action.op) ? 'transfer' : 'storage'
          operations.set(id, { kind, projectId })
          publish()
        }
        const action = data.action
        // 从其他标签页重新识别时，也须等待旧执行者提交最后一批证据再清空记录。
        result =
          action.op === 'reset'
            ? await navigator.locks.request('planet:asset:' + action.id + ':' + action.assetId, () =>
                executeData(action),
              )
            : await executeData(action, () => send({ type: 'step', id, message: name || '正在处理项目数据' }))
        // 当前页面打开、改名或列出项目时一并更新线程卡片的项目名称。
        if (data.action.op === 'list') {
          for (const project of result as ProjectSummary[]) projectNames.set(project.id, project.name)
        } else if (
          data.action.op === 'load' ||
          data.action.op === 'profile' ||
          data.action.op === 'create' ||
          data.action.op === 'import'
        ) {
          const project =
            data.action.op === 'load'
              ? (result as { summary: ProjectSummary }).summary
              : (result as ProjectSummary)
          projectNames.set(project.id, project.name)
          if (active?.job.projectId === project.id) publish()
        }
        if (action.op === 'import')
          changes?.postMessage({ projectId: action.id, summary: result as ProjectSummary })
        if (enabled && ['relink', 'reset', 'delete'].includes(data.action.op)) void pump()
        break
      }
      case 'control': {
        const update = await executeData<QueueUpdate>({
          op: 'control',
          id: data.projectId,
          action: data.action,
          assetIds: data.assetIds,
        })
        const current = active
        applyControl(update)
        changes?.postMessage({ projectId: data.projectId, summary: update.summary, update })
        enabled = true
        failure = undefined
        void pump()
        if (current && update.interrupts.includes(current.lease)) await current.finished
        break
      }
      case 'command': {
        const projectId = data.projectId
        if (data.action === 'wake') {
          enabled = true
          failure = undefined
          void pump()
        } else if (data.action === 'retrySave' && data.assetId) {
          const pending = pendingSaves.get(data.assetId)
          if (pending && pending.job.projectId === projectId) {
            const receipt = await executeData<ProgressReceipt>(pending.write)
            pendingSaves.delete(data.assetId)
            saved(pending.job, receipt.summary, receipt.status, pending.write.elapsedMs, pending.write.error)
            void pump()
          }
        }
        break
      }
    }
    send({ type: 'reply', id, result })
  } catch (error) {
    send({
      type: 'reply',
      id,
      error: error instanceof Error ? error.message : String(error),
      incompatible: (error as { incompatible?: boolean })?.incompatible,
    })
  } finally {
    if (operations.delete(id)) publish()
  }
}

// 与识别一起等待重启前已发出的项目读写，避免更新截断导入或保存。
self.onmessage = ({ data }: MessageEvent<Request & { id: number }>) => {
  if (!['initialize', 'data', 'command', 'control', 'abandon'].includes(data.type)) {
    void handle(data)
    return
  }
  if (updating) {
    send({ type: 'reply', id: data.id, error: '正在更新，请稍后重试' })
    return
  }
  const work = handle(data)
  inFlight.add(work)
  void work.finally(() => inFlight.delete(work))
}
