/** 在数据 Worker 中校验外部备份、收集决定与视频证据的业务约束。 */
import type { Catalog } from '../catalog'
import type { FrameEvidence, LineEvidence } from '../recognition/types'
import { validThresholds } from '../tasks/settings'
import type { AssetStatus, CollectionOverrides, ProjectAsset } from './types'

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
  if (
    !catalog ||
    !/^[0-9a-f]{40}$/.test(catalog.sha) ||
    !Array.isArray(catalog.categories) ||
    !Array.isArray(catalog.items) ||
    !catalog.items.length ||
    !record(catalog.groupTotals)
  )
    throw new Error('图鉴快照不完整')
  const categories = new Set(catalog.categories.map((c) => c.key))
  if (
    categories.size !== 6 ||
    catalog.categories.length !== 6 ||
    !['plants', 'materials', 'creatures', 'cooking', 'furniture', 'appearance'].every((key) =>
      [...categories].some((c) => c === key),
    ) ||
    catalog.categories.some((c) => typeof c.name !== 'string' || !c.name)
  )
    throw new Error('图鉴分类无效')
  for (const totals of Object.values(catalog.groupTotals)) {
    if (!Array.isArray(totals) || totals.some((n) => !Number.isSafeInteger(n) || n < 0))
      throw new Error('分组计数无效')
  }
  const ids = new Set<number>()
  for (const item of catalog.items) {
    if (
      !item ||
      !Number.isSafeInteger(item.id) ||
      item.id <= 0 ||
      ids.has(item.id) ||
      !categories.has(item.category) ||
      typeof item.name !== 'string' ||
      !item.name ||
      typeof item.subcategory !== 'string' ||
      typeof item.icon !== 'string' ||
      !item.icon.startsWith('catalog/' + catalog.sha + '/icons/') ||
      !/^[\w-]+\.(png|webp|jpe?g|avif)$/i.test(item.icon.slice(('catalog/' + catalog.sha + '/icons/').length))
    ) {
      throw new Error('图鉴条目或图标无效')
    }
    ids.add(item.id)
  }
  return ids
}

/** 验证人工收集决定，包括用户对自动结果的明确取消。
 * @param {CollectionOverrides} overrides 项目中的人工决定。
 * @param {Set<number>} ids 项目词库中的 ID。
 * @returns {void} 格式无效或指向其他词库时抛错。
 */
export function validateOverrides(overrides: CollectionOverrides, ids: Set<number>): void {
  if (
    !record(overrides) ||
    Object.entries(overrides).some(
      ([key, value]) => !ids.has(Number(key)) || String(Number(key)) !== key || typeof value !== 'boolean',
    )
  )
    throw new Error('项目人工收集记录无效')
}

/** 检查单行四点框、颜色量纲和候选。
 * @param {LineEvidence} line 备份中的一条识别证据。
 * @param {Set<number>} ids 对应图鉴版本的条目 ID。
 * @returns {boolean} 字段能否用于回看和重算。
 */
function validLine(line: LineEvidence, ids: Set<number>): boolean {
  if (
    !line ||
    typeof line.text !== 'string' ||
    typeof line.normalized !== 'string' ||
    !['ignored', 'unmatched', 'exact', 'approximate'].includes(line.match) ||
    ![line.confidence, line.detectionConfidence].every((v) => nonnegative(v) && v <= 1) ||
    !Array.isArray(line.polygon) ||
    line.polygon.length !== 4 ||
    !line.polygon.every((p) => Array.isArray(p) && p.length === 2 && p.every(nonnegative)) ||
    !Array.isArray(line.candidateIds) ||
    !line.candidateIds.every((id) => ids.has(id)) ||
    (line.ignoredReason !== null && typeof line.ignoredReason !== 'string') ||
    typeof line.alsoGroupTitle !== 'boolean' ||
    (line.distance !== null && (!Number.isSafeInteger(line.distance) || line.distance < 0))
  )
    return false
  if (line.icon === null) return true
  const icon = line.icon
  return (
    !!icon &&
    ['colored', 'uncertain', 'low_saturation'].includes(icon.status) &&
    [
      null,
      'clipped_region',
      'color_matches_background',
      'borderline_saturation',
      'localized_chroma',
    ].includes(icon.reason) &&
    (icon.paleFraction === undefined || (nonnegative(icon.paleFraction) && icon.paleFraction <= 1)) &&
    Array.isArray(icon.xyxy) &&
    icon.xyxy.length === 4 &&
    icon.xyxy.every((n) => Number.isSafeInteger(n) && n >= 0) &&
    [
      icon.coverage,
      icon.backgroundFraction,
      ...(icon.saturatedFraction === null ? [] : [icon.saturatedFraction]),
    ].every((n) => nonnegative(n) && n <= 1) &&
    ['row', 'frame', 'text_height'].includes(icon.spacingSource) &&
    nonnegative(icon.spacing) &&
    nonnegative(icon.labelHeight)
  )
}

/** 素材进度的允许值。 */
const statuses: AssetStatus[] = ['ready', 'queued', 'running', 'paused', 'stopped', 'finished', 'error']

/** 核对素材自身的元信息和识别参数。
 * @param {ProjectAsset} asset 素材元信息。
 * @returns {void} 文件、设置或计数不一致时抛错。
 */
export function validateAsset(asset: ProjectAsset): void {
  if (
    !asset ||
    !['video', 'image'].includes(asset.kind) ||
    typeof asset.id !== 'string' ||
    !asset.id ||
    typeof asset.name !== 'string' ||
    !asset.name ||
    typeof asset.type !== 'string' ||
    !Number.isSafeInteger(asset.size) ||
    asset.size < 0 ||
    !/^[0-9a-f]{64}$/.test(asset.sha256) ||
    !nonnegative(asset.duration) ||
    (asset.kind === 'image' && asset.duration !== 0) ||
    !Number.isSafeInteger(asset.width) ||
    asset.width < 0 ||
    !Number.isSafeInteger(asset.height) ||
    asset.height < 0 ||
    !statuses.includes(asset.status) ||
    !nonnegative(asset.elapsedMs) ||
    !nonnegative(asset.createdAt) ||
    !Number.isSafeInteger(asset.frameCount) ||
    asset.frameCount < 0 ||
    (asset.kind === 'image' && asset.frameCount > 1) ||
    !validThresholds(asset.settings) ||
    !Number.isSafeInteger(asset.settings.workers) ||
    asset.settings.workers < 1 ||
    typeof asset.modelVersion !== 'string' ||
    !asset.modelVersion ||
    (asset.error !== undefined && typeof asset.error !== 'string')
  ) {
    throw new Error('素材元信息或识别设置无效')
  }
}

/** 校验同一素材内一批证据的来源坐标和候选引用。
 * @param {FrameEvidence[]} frames 素材的一次增量或备份中的完整帧。
 * @param {Set<number>} ids 当前项目快照中的图鉴 ID。
 * @param {ProjectAsset} asset 当前素材，用来校验截图单帧约束。
 * @returns {void} 遇到重复编号、损坏证据或越界引用时抛错。
 */
export function validateFrames(frames: FrameEvidence[], ids: Set<number>, asset: ProjectAsset): void {
  if (!Array.isArray(frames)) throw new Error('素材证据格式无效')
  const indices = new Set<number>()
  for (const frame of frames) {
    if (
      !frame ||
      !Number.isSafeInteger(frame.index) ||
      frame.index < 0 ||
      indices.has(frame.index) ||
      !Number.isSafeInteger(frame.timestampUs) ||
      (asset.kind === 'image' && (frame.index !== 0 || frame.timestampUs !== 0)) ||
      !Array.isArray(frame.lines) ||
      !frame.lines.every((line) => validLine(line, ids))
    )
      throw new Error('素材逐帧证据损坏')
    indices.add(frame.index)
  }
}
