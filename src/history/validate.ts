/** 在数据 Worker 中校验外部备份、人工草稿与视频证据的业务约束。 */
import type { Catalog } from '../catalog'
import type { LineEvidence } from '../recognition/types'
import type { Edits } from '../tasks/results'
import { validThresholds, type Thresholds } from '../tasks/settings'
import type { HistoryTask } from './types'

/** 判断是否为普通的键值对象。
 * @param {unknown} value JSON 值。
 * @returns {boolean} 值是否可以安全枚举字段。
 */
function record(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 判断是否为非负且有限的数值。
 * @param {number} value 待检查的度量值。
 * @returns {boolean} 值可用于计数或坐标。
 */
function nonnegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0
}

/** 校验图鉴快照和只允许引用本应用版本化目录的素材路径。
 * @param {Catalog} catalog 备份携带的图鉴资料。
 * @returns {Set<number>} 唯一合法图鉴 ID，用于检查引用。
 */
export function validateCatalog(catalog: Catalog): Set<number> {
  if (!catalog || !/^[0-9a-f]{40}$/.test(catalog.sha) || !Array.isArray(catalog.categories)
    || !Array.isArray(catalog.items) || !catalog.items.length || !record(catalog.groupTotals)) throw new Error('图鉴快照不完整')
  const categories = new Set(catalog.categories.map(c => c.key))
  if (categories.size !== 4 || !['plants', 'materials', 'creatures', 'cooking'].every(key => [...categories].some(c => c === key))
    || catalog.categories.some(c => typeof c.name !== 'string' || !c.name)) throw new Error('图鉴分类无效')
  for (const totals of Object.values(catalog.groupTotals)) {
    if (!Array.isArray(totals) || totals.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('分组计数无效')
  }
  const ids = new Set<number>()
  for (const item of catalog.items) {
    if (!item || !Number.isSafeInteger(item.id) || item.id <= 0 || ids.has(item.id) || !categories.has(item.category)
      || typeof item.name !== 'string' || !item.name || typeof item.subcategory !== 'string'
      || typeof item.icon !== 'string' || !item.icon.startsWith('catalog/' + catalog.sha + '/icons/')
      || !/^[\w-]+\.(png|webp|jpe?g|avif)$/i.test(item.icon.slice(('catalog/' + catalog.sha + '/icons/').length))) {
      throw new Error('图鉴条目或图标无效')
    }
    ids.add(item.id)
  }
  return ids
}

/** 检查人工记录及阈值，不接受指向历史版本之外的编辑。
 * @param {Edits} edits 按原始来源保存的修正。
 * @param {Thresholds} thresholds 分类阈值。
 * @param {Set<number>} ids 任务版本中有效的 ID。
 * @returns {void} 无效时抛出错误。
 */
export function validateEdits(edits: Edits, thresholds: Thresholds, ids: Set<number>): void {
  if (!record(edits) || !validThresholds(thresholds)) throw new Error('结果编辑或阈值无效')
  for (const [key, value] of Object.entries(edits)) {
    if (!(key.startsWith('text:') || (/^id:\d+$/.test(key) && ids.has(Number(key.slice(3)))))
      || !value || typeof value.lit !== 'boolean' || (value.itemId !== null && !ids.has(value.itemId))
      || (value.itemId === null && value.lit)) throw new Error('人工修改指向无效图鉴')
  }
}

/** 检查单行四点框、颜色量纲和候选。
 * @param {LineEvidence} line 备份中的一条识别证据。
 * @param {Set<number>} ids 对应图鉴版本的条目 ID。
 * @returns {boolean} 字段能否用于回看和重算。
 */
function validLine(line: LineEvidence, ids: Set<number>): boolean {
  if (!line || typeof line.text !== 'string' || typeof line.normalized !== 'string'
    || !['ignored', 'unmatched', 'exact', 'approximate'].includes(line.match)
    || ![line.confidence, line.detectionConfidence].every(v => nonnegative(v) && v <= 1)
    || !Array.isArray(line.polygon) || line.polygon.length !== 4 || !line.polygon.every(p => Array.isArray(p) && p.length === 2 && p.every(nonnegative))
    || !Array.isArray(line.candidateIds) || !line.candidateIds.every(id => ids.has(id))
    || (line.ignoredReason !== null && typeof line.ignoredReason !== 'string') || typeof line.alsoGroupTitle !== 'boolean'
    || (line.distance !== null && (!Number.isSafeInteger(line.distance) || line.distance < 0))) return false
  if (line.icon === null) return true
  const icon = line.icon
  return !!icon && ['colored','uncertain','low_saturation'].includes(icon.status)
    && [null,'clipped_region','color_matches_background','borderline_saturation','localized_chroma'].includes(icon.reason)
    && (icon.paleFraction === undefined || (nonnegative(icon.paleFraction) && icon.paleFraction <= 1))
    && Array.isArray(icon.xyxy) && icon.xyxy.length === 4 && icon.xyxy.every(n => Number.isSafeInteger(n) && n >= 0)
    && [icon.coverage, icon.backgroundFraction, ...(icon.saturatedFraction === null ? [] : [icon.saturatedFraction])].every(n => nonnegative(n) && n <= 1)
    && ['row','frame','text_height'].includes(icon.spacingSource) && nonnegative(icon.spacing) && nonnegative(icon.labelHeight)
}

/** 检查任务快照、元信息、帧号和全部原始证据。
 * @param {HistoryTask} task 待导入或持久化的任务。
 * @param {Catalog} catalog 任务引用的词库快照。
 * @returns {void} 通过校验后才允许写入数据库。
 */
export function validateTask(task: HistoryTask, catalog: Catalog): void {
  const ids = validateCatalog(catalog)
  if (!task || typeof task.id !== 'string' || !task.id || !nonnegative(task.createdAt) || !nonnegative(task.elapsedMs)
    || !['finished','stopped','error'].includes(task.status) || task.catalogSha !== catalog.sha
    || typeof task.modelVersion !== 'string' || !task.modelVersion || !validThresholds(task.settings)
    || !Number.isSafeInteger(task.settings.workers) || task.settings.workers < 1
    || !Array.isArray(task.frames)) throw new Error('任务元信息或设置快照无效')
  const meta = task.videoMeta
  if (!meta || typeof meta.name !== 'string' || !meta.name || typeof meta.type !== 'string'
    || !Number.isSafeInteger(meta.size) || meta.size < 0 || !nonnegative(meta.duration)
    || ![meta.width, meta.height].every(v => Number.isSafeInteger(v) && v > 0)
    || (meta.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(meta.sha256))) throw new Error('视频元信息无效')
  validateEdits(task.edits, task.thresholds, ids)
  const indices = new Set<number>()
  for (const frame of task.frames) {
    if (!frame || !Number.isSafeInteger(frame.index) || frame.index < 0 || indices.has(frame.index)
      || !Number.isSafeInteger(frame.timestampUs) || !Array.isArray(frame.lines)
      || !frame.lines.every(line => validLine(line, ids))) throw new Error('逐帧证据损坏或帧号重复')
    indices.add(frame.index)
  }
  if (task.status === 'finished' && (!indices.size || task.frames.some(frame => frame.index >= indices.size))) {
    throw new Error('已完成任务的帧号不连续')
  }
}
