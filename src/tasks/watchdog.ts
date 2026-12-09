/** 前台等待超时与取消，后台挂起的浏览器不会消耗期限。 */

/** 启动可取消的前台超时计时器，文档重新显示时至少保留一段宽限。
 * @param {number} milliseconds 允许的前台等待毫秒数。
 * @param {Function} onTimeout 到期后的单次回调。
 * @param {number} graceMs 从后台恢复时保留的最少毫秒数。
 * @returns {Function} 移除定时器和文档监听的取消函数。
 */
export function foregroundTimeout(milliseconds: number, onTimeout: () => void, graceMs = 10_000): () => void {
  // Worker 没有 document。冻结期间浏览器可能同时暂停超时和推理，唤醒后的迟到计时器先给回包一次机会。
  if (typeof document === 'undefined') {
    let due = performance.now() + milliseconds
    let timer = self.setTimeout(expire, milliseconds)
    /** 仅在线程可以准时处理事件时确认超时。
     * @returns {void} 过期则通知调用者，明显的挂起延迟则保留恢复宽限。
     */
    function expire(): void {
      if (performance.now() - due > graceMs) {
        due = performance.now() + graceMs
        timer = self.setTimeout(expire, graceMs)
        return
      }
      onTimeout()
    }
    return () => self.clearTimeout(timer)
  }
  let remaining = milliseconds
  let started = 0
  let timer: number | undefined
  let suspended = false
  let closed = false

  /** 停止扣减前台时间。
   * @returns {void} 保留当前剩余期限。
   */
  function pause(): void {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    remaining = Math.max(0, remaining - (performance.now() - started))
  }
  /** 开始或继续等待；回调到期时再检查实际可见性。
   * @param {boolean} restored 是否刚从后台恢复。
   * @returns {void} 前台可见时设置一次定时器。
   */
  function arm(restored: boolean): void {
    if (closed || suspended || document.hidden || timer !== undefined) return
    if (restored) remaining = Math.max(remaining, graceMs)
    started = performance.now()
    timer = window.setTimeout(() => {
      if (document.hidden || suspended) {
        pause()
        return
      }
      cancel()
      onTimeout()
    }, remaining)
  }
  /** 按文档当前可见性恢复或挂起等待。
   * @returns {void} 调整前台计时。
   */
  function visibility(): void {
    if (document.hidden) pause()
    else arm(true)
  }
  /** 页面被缓存或冻结时停止计时。
   * @returns {void} 等待对应的恢复事件。
   */
  function hide(): void {
    suspended = true
    pause()
  }
  /** 页面恢复时重新检查可见性。
   * @returns {void} 恢复前台宽限。
   */
  function show(): void {
    suspended = false
    arm(true)
  }
  /** 释放本次等待持有的所有浏览器资源。
   * @returns {void} 重复取消安全。
   */
  function cancel(): void {
    if (closed) return
    closed = true
    pause()
    document.removeEventListener('visibilitychange', visibility)
    document.removeEventListener('freeze', hide)
    document.removeEventListener('resume', show)
    window.removeEventListener('pagehide', hide)
    window.removeEventListener('pageshow', show)
  }
  document.addEventListener('visibilitychange', visibility)
  document.addEventListener('freeze', hide)
  document.addEventListener('resume', show)
  window.addEventListener('pagehide', hide)
  window.addEventListener('pageshow', show)
  arm(false)
  return cancel
}

/** 可中止的前台等待参数。 */
interface WaitOptions<T> {
  /** 允许等待的前台时间。 */
  milliseconds: number
  /** 超时后交给页面的错误。 */
  message: string
  /** 发出任务终止的信号。 */
  signal: AbortSignal
  /** 释放超时或终止后才返回的资源。 */
  onLate?: (value: T) => void
}

/** 使解码等不可直接取消的 Promise 可被任务立即中断，接收并释放其迟到返回值。
 * @param {Promise<T>} operation 正在执行的操作。
 * @param {WaitOptions<T>} options 前台期限、外部停止信号与迟到清理。
 * @returns {Promise<T>} 操作值，或超时、终止、底层失败。
 */
export function waitForForeground<T>(operation: Promise<T>, options: WaitOptions<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cancel = foregroundTimeout(options.milliseconds, () => fail(new Error(options.message)))
    /** 结束失败的等待，后续底层成功结果进入独立清理分支。
     * @param {unknown} reason 错误或停止原因。
     * @returns {void} 触发拒绝并释放监听器。
     */
    function fail(reason: unknown): void {
      if (settled) return
      settled = true
      cancel()
      options.signal.removeEventListener('abort', abort)
      reject(reason)
    }
    /** 将任务的停止信号传给该等待。
     * @returns {void} 同步结束等待。
     */
    function abort(): void {
      fail(new Error('识别任务已中止'))
    }
    options.signal.addEventListener('abort', abort, { once: true })
    if (options.signal.aborted) abort()
    operation.then((value) => {
      if (settled) {
        options.onLate?.(value)
        return
      }
      settled = true
      cancel()
      options.signal.removeEventListener('abort', abort)
      resolve(value)
    }, fail)
  })
}
