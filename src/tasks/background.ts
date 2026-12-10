/** 应用生命周期内唯一的调度器连接。路由仅订阅状态，退出路由不会终止任务。 */
import type { DataRequest, ProjectSummary, QueueAction } from '../projects/types'
import type { BackgroundState, Command, ProjectEvent, Request, Response } from './background-types'
import { loadSettings, saveSettings } from './settings'
import { foregroundTimeout } from './watchdog'

export type { BackgroundState, ProjectEvent } from './background-types'

let worker: Worker | undefined
let sequence = 0
let budget = loadSettings().workers
let state: BackgroundState = { workers: [], queued: 0 }
let subscription: { projectId: string; listen(event: ProjectEvent): void } | undefined
let initialized = false
let probing = false
let recoveryKey: string | undefined
const listeners = new Set<() => void>()
const summaries = new Set<(summary: ProjectSummary) => void>()
const waiting = new Map<
  number,
  { resolve(value: unknown): void; reject(error: Error): void; step?(message: string): void }
>()

/** 更新外部存储订阅者。 */
function publish(next: BackgroundState) {
  state = next
  for (const listen of listeners) listen()
}

/** 页面的任务工作状态发生变化时，通知调度器选取一份预览。 */
function watch() {
  worker?.postMessage({ type: 'watch', projectId: subscription?.projectId, visible: !document.hidden })
}

/** 释放失联线程；在同一素材第二次失联时让用户决定是否再次尝试。
 * @param {string} reason 当前错误的界面提示。
 */
function disconnect(reason: string) {
  const active = state.active
  worker?.terminate()
  worker = undefined
  for (const entry of waiting.values()) entry.reject(new Error(reason))
  waiting.clear()
  publish({ workers: [], queued: 0, error: reason })
  if (!initialized || !active) return
  if (recoveryKey === active.assetId) {
    void call({
      type: 'abandon',
      projectId: active.projectId,
      assetId: active.assetId,
      lease: active.lease,
      error: reason,
    })
      .then(() => background.command('wake', active.projectId))
      .catch((error) => publish({ workers: [], queued: 0, error: String(error) }))
    return
  }
  recoveryKey = active.assetId
  void background
    .command('wake', active.projectId)
    .catch((error) => publish({ workers: [], queued: 0, error: String(error) }))
}

/** 首次使用时创建唯一 Worker 并分发关联响应、进度和预览。
 * @returns {Worker} 页面内复用的调度 Worker。
 */
function connect(): Worker {
  if (worker) return worker
  const current = new Worker(new URL('./coordinator.worker.ts', import.meta.url), {
    type: 'module',
    name: '项目任务调度',
  })
  worker = current
  current.onerror = (event) => {
    if (worker === current) disconnect(event.message || '后台调度线程已中断')
  }
  current.onmessageerror = () => {
    if (worker === current) disconnect('后台调度消息无法读取')
  }
  current.onmessage = ({ data }: MessageEvent<Response>) => {
    if (current !== worker) return
    if (data.type === 'state') {
      publish(data.state)
      return
    }
    if (data.type === 'summary') {
      for (const listen of summaries) listen(data.summary)
      return
    }
    if (data.type === 'project') {
      if (subscription?.projectId === data.projectId) subscription.listen(data.event)
      return
    }
    const pending = waiting.get(data.id)
    if (!pending) return
    if (data.type === 'step') {
      pending.step?.(data.message)
      return
    }
    if (data.error) pending.reject(Object.assign(new Error(data.error), { incompatible: data.incompatible }))
    else pending.resolve(data.result)
  }
  current.postMessage({ type: 'budget', limit: budget })
  watch()
  return current
}

/** 请求按编号结算；资源加载或哈希计算有进展时重置前台超时。
 * @param {Request} message 调度命令。
 * @param {Function} step 可选的进度通知。
 * @param {number} timeout 无响应的前台期限。
 * @returns {Promise<T>} 对应消息的执行结果。
 */
function call<T>(message: Request, step?: (value: string) => void, timeout = 300_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const target = connect()
    const id = ++sequence
    let cancel: (() => void) | undefined
    const arm = () => {
      cancel?.()
      cancel = foregroundTimeout(timeout, () => {
        if (worker === target) disconnect('后台任务长时间没有响应，已保留上次保存的进度。')
      })
    }
    waiting.set(id, {
      resolve(value) {
        cancel?.()
        waiting.delete(id)
        resolve(value as T)
      },
      reject(error) {
        cancel?.()
        waiting.delete(id)
        reject(error)
      },
      step(value) {
        arm()
        step?.(value)
      },
    })
    arm()
    try {
      target.postMessage({ ...message, id })
    } catch (error) {
      cancel?.()
      waiting.delete(id)
      reject(error)
    }
  })
}

/** 查询或写入项目数据，共用调度线程与配额。
 * @param {DataRequest} action 项目数据库请求。
 * @returns {Promise<T>} 操作结果。
 */
export function dataRequest<T>(action: DataRequest): Promise<T> {
  return call({ type: 'data', action })
}

/** 页面获取的调度控制接口。 */
export const background = {
  /** 等待当前页面的事务和最后一批识别证据保存。
   * @returns {Promise<void>} 此调度器已停止领取任务，可以安全重启。
   */
  async prepareUpdate(): Promise<void> {
    if (worker) await call({ type: 'prepareUpdate' })
  },
  /** 更新取消或失败后恢复队列。
   * @returns {Promise<void>} 原调度器可重新领取任务。
   */
  async resumeAfterUpdate(): Promise<void> {
    if (worker) await call({ type: 'resumeAfterUpdate' })
  },
  snapshot: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  onSummary(listener: (summary: ProjectSummary) => void) {
    summaries.add(listener)
    return () => {
      summaries.delete(listener)
    }
  },
  watchProject(projectId: string, listen: (event: ProjectEvent) => void) {
    const entry = { projectId, listen }
    subscription = entry
    watch()
    return () => {
      if (subscription === entry) {
        subscription = undefined
        watch()
      }
    }
  },
  getBudget: () => budget,
  /** 保存设备上限并通知正在运行的调度器调整实际槽位。
   * @param {number} limit 允许同时推理的核心数量。
   * @returns {void} 配额已写入本机设置。
   */
  setBudget(limit: number) {
    if (budget === limit) return
    saveSettings({ ...loadSettings(), workers: limit })
    budget = limit
    worker?.postMessage({ type: 'budget', limit })
    publish({ ...state })
  },
  command(action: Command, projectId: string, assetId?: string): Promise<void> {
    return call({ type: 'command', action, projectId, assetId })
  },
  /** 提交项目中明确选中的一组素材，批量范围在点击时固定。
   * @param {QueueAction} action 开始、暂停或停止。
   * @param {string} projectId 当前项目。
   * @param {string[]} assetIds 用户操作的素材。
   * @returns {Promise<void>} 状态转换已提交。
   */
  control(action: QueueAction, projectId: string, assetIds: string[]): Promise<void> {
    return call({ type: 'control', action, projectId, assetIds })
  },
  async initialize(step: (message: string) => void) {
    await call({ type: 'initialize' }, step, 120_000)
    initialized = true
    await this.command('wake', '')
  },
}

/** 单线程 WASM 阻塞时由页面检测调度器；页面在后台时仅依赖持久化检查点。 */
function checkConnection(restored = false) {
  if (document.hidden || (!restored && probing) || !state.active || !worker) return
  probing = true
  void call({ type: 'ping' }, undefined, restored ? 30_000 : 120_000)
    .catch(() => undefined)
    .finally(() => {
      probing = false
    })
}
window.addEventListener('pageshow', () => {
  worker?.postMessage({ type: 'foreground' })
  watch()
  checkConnection(true)
})
document.addEventListener('visibilitychange', () => {
  watch()
  if (!document.hidden) {
    worker?.postMessage({ type: 'foreground' })
    checkConnection(true)
  }
})
window.setInterval(checkConnection, 15_000)
