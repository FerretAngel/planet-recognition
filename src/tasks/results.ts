/** 从原始帧证据生成可重算的图鉴卡片并套用独立人工修改，以最终 ID 去重。 */
import type { Catalog, Category } from '../catalog'
import type { FrameEvidence, LineEvidence } from '../recognition/types'
import { validThresholds, type Thresholds } from './settings'

/** 最终对应关系和点亮状态，键是 OCR 聚合来源或手动添加的图鉴。 */
export type Edits = Record<string, { itemId: number | null; lit: boolean }>
/** 单条原始证据和视频帧的位置。 */
export interface Observation {
  /** 从零开始的显示帧号。 */
  index: number
  /** 原视频显示时间戳（微秒）。 */
  timestampUs: number
  /** 此观察所引用的不可变 OCR 记录。 */
  line: LineEvidence
}
/** 阈值分类及人工校对后的单个展示条目。 */
export interface ResultCard {
  /** 最终展示键。 */
  key: string
  /** 构成本卡片的修改键，对合并记录一起应用校对。 */
  sourceKeys: string[]
  /** 可为空的最终图鉴 ID。 */
  itemId: number | null
  /** 当前展示名。 */
  name: string
  /** 对应的首版分类；跨类且 ID 未确定时为空。 */
  category: Category | null
  /** 识别状态独立于人工修改。 */
  status: 'exact' | 'approximate' | 'uncertain' | 'failed'
  /** 已应用人工修改的最终点亮值。 */
  lit: boolean
  /** 是否被人工校对。 */
  edited: boolean
  /** 全部原始证据，默认优先记录排在最前。 */
  observations: Observation[]
}

/** 对识别证据稳定排序，保持在多 Worker 返回乱序时结果可复现。
 * @param {Observation} a 第一条证据。
 * @param {Observation} b 第二条证据。
 * @returns {number} 升序比较结果。
 */
function compareEvidence(a: Observation, b: Observation): number {
  return (
    Number(b.line.match === 'exact') - Number(a.line.match === 'exact') ||
    b.line.confidence - a.line.confidence ||
    a.index - b.index ||
    (a.line.polygon[0]?.[1] ?? 0) - (b.line.polygon[0]?.[1] ?? 0) ||
    (a.line.polygon[0]?.[0] ?? 0) - (b.line.polygon[0]?.[0] ?? 0)
  )
}

const statusRank = { exact: 3, approximate: 2, uncertain: 1, failed: 0 }

/** 聚合证据和修改，原始帧及其候选始终保留。
 * @param {FrameEvidence[]} frames 同一任务的全部已完成帧，可乱序。
 * @param {Catalog} catalog 任务对应版本的词库。
 * @param {Thresholds} thresholds 当前结果阈值。
 * @param {Edits} edits 页面草稿或已保存的人工修改。
 * @returns {ResultCard[]} 按最终图鉴去重的可编辑卡片。
 */
export function deriveResults(
  frames: FrameEvidence[],
  catalog: Catalog,
  thresholds: Thresholds,
  edits: Edits = {},
): ResultCard[] {
  if (!validThresholds(thresholds)) throw new Error('结果阈值无效')
  const byId = new Map(catalog.items.map((item) => [item.id, item]))
  const categories = new Map<string, Category | 'excluded'>(
    catalog.categories.map((row) => [row.name, row.key]),
  )
  categories.set('家具', 'excluded')
  categories.set('服饰', 'excluded')
  const sources = new Map<string, ResultCard>()
  for (const frame of frames) {
    // 只接受完整标题或完整标题加进度的 OCR 行。首页并列分类不作为单类标题。
    const recognized = new Set<Category | 'excluded'>()
    for (const line of frame.lines) {
      const progress = /^(.*?)(\d+)[/⁄∕](\d+)$/u.exec(line.normalized)
      const header =
        progress && +progress[3] > 0 && +progress[2] <= +progress[3] ? progress[1] : line.normalized
      const category = categories.get(header)
      if (category) recognized.add(category)
    }
    if (recognized.size > 1 || frame.lines.some((line) => line.normalized === '万象收藏')) continue
    const page = recognized.size === 1 ? recognized.values().next().value : undefined
    if (page === 'excluded') continue
    for (const line of frame.lines) {
      if (line.match === 'ignored') continue
      const candidates = line.candidateIds.filter(
        (id) => byId.has(id) && (!page || byId.get(id)?.category === page),
      )
      const itemId = candidates.length === 1 ? candidates[0] : null
      const item = itemId === null ? undefined : byId.get(itemId)
      const key = item ? 'id:' + item.id : 'text:' + line.normalized
      const hasMatch = candidates.length > 0 && (line.match === 'exact' || line.match === 'approximate')
      let status: ResultCard['status'] = 'failed'
      if (hasMatch && line.confidence > thresholds.low) {
        status = 'uncertain'
        if (item && line.confidence > thresholds.high && line.icon && line.icon.status !== 'uncertain') {
          status = line.match === 'exact' ? 'exact' : 'approximate'
        }
      }
      const lit = (status === 'exact' || status === 'approximate') && line.icon?.status === 'colored'
      let card = sources.get(key)
      if (!card) {
        card = {
          key,
          itemId,
          sourceKeys: [key],
          name: item?.name ?? line.text,
          category: item?.category ?? null,
          status,
          lit: false,
          edited: false,
          observations: [],
        }
        sources.set(key, card)
      }
      card.lit ||= lit
      if (statusRank[status] > statusRank[card.status]) card.status = status
      card.observations.push({ index: frame.index, timestampUs: frame.timestampUs, line })
    }
  }

  // 从“未点亮图鉴”中人工补录的条目可能没有任何 OCR 证据。
  for (const key of Object.keys(edits)) {
    if (sources.has(key) || !key.startsWith('id:')) continue
    const item = byId.get(Number(key.slice(3)))
    if (item)
      sources.set(key, {
        key,
        itemId: item.id,
        name: item.name,
        category: item.category,
        sourceKeys: [key],
        lit: false,
        status: 'failed',
        edited: false,
        observations: [],
      })
  }

  // 人工重新归属可能合并多个旧卡片。保留每个来源及所有证据。
  const merged = new Map<string, ResultCard>()
  for (const source of sources.values()) {
    const edit = Object.hasOwn(edits, source.key) ? edits[source.key] : undefined
    const target = edit?.itemId != null ? byId.get(edit.itemId) : undefined
    if (edit) {
      source.edited = true
      source.itemId = target?.id ?? null
      source.lit = !!target && edit.lit
      source.name = target?.name ?? source.name
      source.category = target?.category ?? null
    }
    source.key = source.itemId !== null ? 'id:' + source.itemId : edit ? 'excluded:' + source.key : source.key
    const existing = merged.get(source.key)
    if (!existing) {
      merged.set(source.key, source)
      continue
    }
    if (source.edited && !existing.edited) existing.lit = source.lit
    else if (source.edited === existing.edited) existing.lit ||= source.lit
    existing.edited ||= source.edited
    existing.sourceKeys.push(...source.sourceKeys)
    for (const observation of source.observations) existing.observations.push(observation)
    if (statusRank[source.status] > statusRank[existing.status]) existing.status = source.status
  }
  const cards = [...merged.values()]
  for (const card of cards) {
    card.observations.sort(compareEvidence)
    if (card.itemId === null && card.observations.length) card.name = card.observations[0].line.text
  }
  return cards.sort((a, b) => (a.itemId ?? Infinity) - (b.itemId ?? Infinity) || a.key.localeCompare(b.key))
}

/** 生成首版点亮图鉴导出结构。
 * @param {ResultCard[]} cards 应用当前草稿后的结果。
 * @param {Catalog} catalog 任务对应版本的图鉴。
 * @returns {{version:number,items:object[]}} 仅含最终点亮图鉴和 Wiki 分类的结果。
 */
export function exportLit(cards: ResultCard[], catalog: Catalog) {
  const ids = new Set(cards.filter((card) => card.lit && card.itemId !== null).map((card) => card.itemId))
  const labels = new Map(catalog.categories.map((c) => [c.key, c.name]))
  return {
    version: 1,
    items: catalog.items
      .filter((item) => ids.has(item.id))
      .map(({ id, name, category, subcategory }) => ({
        id,
        name,
        category: labels.get(category)!,
        subcategory,
      }))
      .sort((a, b) => a.id - b.id),
  }
}
