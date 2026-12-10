/** 新任务默认设置、可用并发范围和快照校验。 */

/** 每次结果派生使用的文字置信度阈值。 */
export interface Thresholds {
  /** 大于此值的唯一候选可用于自动点亮。 */
  high: number
  /** 等于或低于此值的候选分类为失败。 */
  low: number
}

/** 新任务启动时复制并锁定的运行参数。 */
export interface TaskSettings extends Thresholds {
  /** 可同时识别帧的计算核心上限，首个优先使用 GPU。 */
  workers: number
}

const storageKey = 'planet:recognition:settings'
export const defaultThresholds: Thresholds = { high: 0.65, low: 0.5 }

/** 读取设备报告的并发上限。
 * @returns {number} 至少一个逻辑处理器。
 */
export function maxWorkers(): number {
  return Math.max(1, Math.floor(navigator.hardwareConcurrency || 1))
}

/** 判断两个置信阈值可用于派生结果。
 * @param {Thresholds} values 待验证的阈值。
 * @returns {boolean} 数值满足 0 ≤ L < H ≤ 1。
 */
export function validThresholds(values: Thresholds): boolean {
  return (
    !!values &&
    Number.isFinite(values.high) &&
    Number.isFinite(values.low) &&
    values.low >= 0 &&
    values.low < values.high &&
    values.high <= 1
  )
}

/** 加载默认值，设备变化时重新约束 Worker 个数。
 * @returns {TaskSettings} 可用于创建新任务的独立对象。
 */
export function loadSettings(): TaskSettings {
  const maximum = maxWorkers()
  const defaults = { ...defaultThresholds, workers: 1 }
  try {
    const saved: TaskSettings & { version?: number } = JSON.parse(localStorage.getItem(storageKey) || 'null')
    if (validThresholds(saved)) {
      // 旧版本把调度线程计入配额，升级时沿用阈值并恢复单核心默认值。
      const workers =
        saved.version === 2 && Number.isInteger(saved.workers)
          ? Math.max(1, Math.min(saved.workers, maximum))
          : 1
      return { high: saved.high, low: saved.low, workers }
    }
  } catch {
    /* 存储不可读时可以使用默认值。 */
  }
  return defaults
}

/** 持久化下一次任务的本地默认值。
 * @param {TaskSettings} settings 合法的阈值和并发数。
 * @returns {void} 写入失败时报告错误，由页面保留设置草稿。
 */
export function saveSettings(settings: TaskSettings): void {
  if (
    !validThresholds(settings) ||
    !Number.isInteger(settings.workers) ||
    settings.workers < 1 ||
    settings.workers > maxWorkers()
  ) {
    throw new Error('置信度阈值或并发数超出范围')
  }
  localStorage.setItem(storageKey, JSON.stringify({ ...settings, version: 2 }))
}
