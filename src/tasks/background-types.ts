/** 页面与应用级调度 Worker 交换的进度、控制请求和项目事件。 */
import type { AssetStatus, DataRequest, ProjectSummary, QueueAction, QueueUpdate } from '../projects/types'
import type { FrameEvidence } from '../recognition/types'
import type { TaskProgress } from './scheduler'

/** 后台面板的一张线程卡片。 */
export interface WorkerActivity {
  /** 在当前任务中的稳定线程编号，零为调度线程。 */
  id: number
  /** 线程当前承担的工作类别。 */
  kind: 'schedule' | 'ocr' | 'storage' | 'transfer'
  /** OCR 会话报告的实际后端，准备期间未知。 */
  provider?: 'webgpu' | 'wasm'
  /** 任务所属的项目名称，全局操作时省略。 */
  project?: string
  /** 当前阶段或退出状态。 */
  status: string
}

/** 全应用共用的轻量任务快照。 */
export interface BackgroundState {
  /** 当前正在执行的素材及其已完成帧数。 */
  active?: { projectId: string; assetId: string; name: string; lease: string; progress: TaskProgress }
  /** 已分配的真实 Worker 及其当前工作。 */
  workers: WorkerActivity[]
  /** 当前执行素材之外的待处理素材数。 */
  queued: number
  /** 调度器故障，保留到下一次成功启动。 */
  error?: string
}

/** 单个正在浏览的项目所需的增量。 */
export type ProjectEvent =
  | { type: 'refresh' }
  | { type: 'queue'; update: QueueUpdate }
  | { type: 'frame'; assetId: string; frame: FrameEvidence }
  | {
      type: 'saved'
      assetId: string
      summary: ProjectSummary
      status: AssetStatus
      elapsedMs: number
      error?: string
    }
  | { type: 'unsaved'; assetId: string; frames: FrameEvidence[]; error: string }

/** 用户可对项目队列发出的指令。 */
export type Command = 'wake' | 'retrySave'

/** 页面发给唯一调度器的消息。 */
export type Request =
  | { type: 'initialize' | 'prepareUpdate' | 'resumeAfterUpdate' }
  | { type: 'data'; action: DataRequest }
  | { type: 'command'; action: Command; projectId: string; assetId?: string }
  | { type: 'control'; action: QueueAction; projectId: string; assetIds: string[] }
  | { type: 'abandon'; projectId: string; assetId: string; lease: string; error: string }
  | { type: 'budget'; limit: number }
  | { type: 'watch'; projectId?: string; visible: boolean }
  | { type: 'foreground' | 'ping' }

/** 调度器发送的消息，只有请求回应和初始化进展携带关联编号。 */
export type Response =
  | { type: 'reply'; id: number; result?: unknown; error?: string; incompatible?: boolean }
  | { type: 'step'; id: number; message: string }
  | { type: 'state'; state: BackgroundState }
  | { type: 'summary'; summary: ProjectSummary }
  | { type: 'project'; projectId: string; event: ProjectEvent }
