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
  /** 排名最高的证据，结果列表可直接读取。 */
  bestObservation?: Observation
  /** 当前快照的全部原始证据，按需排序。 */
  observations: Observation[]
}

/** 对识别证据稳定排序，保持在多 Worker 返回乱序时结果可复现。
 * @param {Observation} a 第一条证据。
 * @param {Observation} b 第二条证据。
 * @returns {number} 升序比较结果。
 */
function compareEvidence(a: Observation, b: Observation): number {
  return (
    b.line.confidence - a.line.confidence ||
    Number(b.line.match === 'exact') - Number(a.line.match === 'exact') ||
    a.index - b.index ||
    (a.line.polygon[0]?.[1] ?? 0) - (b.line.polygon[0]?.[1] ?? 0) ||
    (a.line.polygon[0]?.[0] ?? 0) - (b.line.polygon[0]?.[0] ?? 0)
  )
}

const statusRank = { exact: 3, approximate: 2, uncertain: 1, failed: 0 }

/** 一个 OCR 来源的单调追加证据。阈值或词库变化时从原始帧重建。 */
interface SourceResult {
  /** 自动识别出的唯一条目。 */
  itemId: number | null
  /** 在当前阈值下的最佳分类。 */
  status: ResultCard['status']
  /** 是否存在可靠彩色证据。 */
  lit: boolean
  /** 排名最高的单条证据。 */
  best?: Observation
  /** 顺序仅追加，无需复制已有证据。 */
  records: Observation[]
}

/** 已确认的修改按最近确认次序保存，保持旧版对象格式及 JSON 往返次序。
 * @param {Edits} edits 已有修改。
 * @param {string[]} keys 卡片涉及的全部来源。
 * @param {number|null} itemId 确认后的目标 ID。
 * @param {boolean} lit 点亮状态。
 * @returns {Edits} 新确认的来源排在末尾的独立草稿。
 */
export function applyEdit(edits: Edits, keys: string[], itemId: number | null, lit: boolean): Edits {
  const next = { ...edits }
  for (const key of keys) {
    delete next[key]
    next[key] = { itemId, lit: itemId !== null && lit }
  }
  return next
}

/** 根据固定阈值逐帧维护证据来源，用同一规则生成实时与历史结果。 */
export class ResultAccumulator {
  private readonly byId: Map<number, Catalog['items'][number]>
  private readonly categories: Map<string, Category | 'excluded'>
  private readonly sources = new Map<string, SourceResult>()

  /** 建立任务使用的分类与条目索引。
   * @param {Catalog} catalog 固定词库快照。
   * @param {Thresholds} thresholds 本轮派生的阈值。
   */
  constructor(catalog: Catalog, private readonly thresholds: Thresholds) {
    if (!validThresholds(thresholds)) throw new Error('结果阈值无效')
    this.byId = new Map(catalog.items.map(item => [item.id, item]))
    this.categories = new Map<string, Category | 'excluded'>(catalog.categories.map(row => [row.name, row.key]))
    this.categories.set('家具', 'excluded')
    this.categories.set('服饰', 'excluded')
  }

  /** 处理一帧并追加到对应来源，保留原始候选和文字框。
   * @param {FrameEvidence} frame 新返回的完整原始证据。
   * @returns {void} 只访问该帧的文字行。
   */
  add(frame: FrameEvidence): void {
    const recognized = new Set<Category | 'excluded'>()
    for (const line of frame.lines) {
      if (line.normalized === '万象收藏') return
      const progress = /^(.*?)(\d+)[/⁄∕](\d+)$/u.exec(line.normalized)
      const header = progress && +progress[3] > 0 && +progress[2] <= +progress[3] ? progress[1] : line.normalized
      const category = this.categories.get(header)
      if (category) recognized.add(category)
    }
    const page = recognized.values().next().value
    if (recognized.size > 1 || page === 'excluded') return
    for (const line of frame.lines) {
      if (line.match === 'ignored') continue
      const candidates = line.candidateIds.filter(id => this.byId.has(id) && (!page || this.byId.get(id)?.category === page))
      const itemId = candidates.length === 1 ? candidates[0] : null
      const key = itemId === null ? 'text:' + line.normalized : 'id:' + itemId
      let status: ResultCard['status'] = 'failed'
      if (candidates.length && (line.match === 'exact' || line.match === 'approximate') && line.confidence > this.thresholds.low) {
        status = itemId !== null && line.confidence > this.thresholds.high && line.icon && line.icon.status !== 'uncertain'
          ? line.match : 'uncertain'
      }
      let entry = this.sources.get(key)
      if (!entry) {
        entry = { itemId, status, lit: false, records: [] }
        this.sources.set(key, entry)
      }
      const observation = { index: frame.index, timestampUs: frame.timestampUs, line }
      entry.records.push(observation)
      if (!entry.best || compareEvidence(observation, entry.best) < 0) entry.best = observation
      entry.lit ||= (status === 'exact' || status === 'approximate') && line.icon?.status === 'colored'
      if (statusRank[status] > statusRank[entry.status]) entry.status = status
    }
  }

  /** 投影当前来源与草稿。按来源数量整理摘要；只在打开详情时展开此时已经返回的证据。
   * @param {Edits} edits 用户修改，后确认的修改优先。
   * @returns {ResultCard[]} 独立的展示快照。
   */
  snapshot(edits: Edits = {}): ResultCard[] {
    const merged = new Map<string, { card: ResultCard; spans: Array<{ records: Observation[]; length: number }> }>()
    const keys = new Set([...this.sources.keys(), ...Object.keys(edits)])
    for (const sourceKey of keys) {
      const source = this.sources.get(sourceKey)
      const originalId = source?.itemId ?? (sourceKey.startsWith('id:') ? Number(sourceKey.slice(3)) : null)
      const original = originalId === null ? undefined : this.byId.get(originalId)
      if (!source && !original) continue
      const edited = Object.hasOwn(edits, sourceKey)
      const itemId = edited ? edits[sourceKey].itemId : originalId
      const item = itemId === null ? undefined : this.byId.get(itemId)
      const key = item ? 'id:' + item.id : edited ? 'excluded:' + sourceKey : sourceKey
      let group = merged.get(key)
      if (!group) {
        // 固定每个来源当前的长度；以后追加的帧无法改变已打开详情的内容。
        const spans: Array<{ records: Observation[]; length: number }> = []
        let expanded: Observation[] | undefined
        const card: ResultCard = {
          key, itemId: item?.id ?? null, category: item?.category ?? null, name: item?.name ?? original?.name ?? '',
          status: 'failed', edited: false, lit: false, sourceKeys: [],
          /** 按需展开当前卡片的固定证据范围。
           * @returns {Observation[]} 置信度优先排列的证据。
           */
          get observations() {
            if (!expanded) {
              expanded = []
              for (const span of spans) for (let i = 0; i < span.length; i++) expanded.push(span.records[i])
              expanded.sort(compareEvidence)
            }
            return expanded
          },
        }
        group = { card, spans }
        merged.set(key, group)
      }
      const { card, spans } = group
      card.sourceKeys.push(sourceKey)
      if (source) {
        spans.push({ records: source.records, length: source.records.length })
        card.lit ||= source.lit
        if (statusRank[source.status] > statusRank[card.status]) card.status = source.status
        if (source.best && (!card.bestObservation || compareEvidence(source.best, card.bestObservation) < 0)) {
          card.bestObservation = source.best
          if (!item) card.name = source.best.line.text
        }
      }
    }
    // 独立应用人工确认的顺序，结果不受后到帧、来源插入次序或 JSON 往返影响。
    for (const [sourceKey, edit] of Object.entries(edits)) {
      if (!this.sources.has(sourceKey) && !(sourceKey.startsWith('id:') && this.byId.has(Number(sourceKey.slice(3))))) continue
      const key = edit.itemId !== null && this.byId.has(edit.itemId) ? 'id:' + edit.itemId : 'excluded:' + sourceKey
      const card = merged.get(key)?.card
      if (card) { card.edited = true; card.lit = card.itemId !== null && edit.lit }
    }
    return [...merged.values()].map(group => group.card)
      .sort((a,b) => (a.itemId ?? Infinity) - (b.itemId ?? Infinity) || a.key.localeCompare(b.key))
  }
}

/** 使用与实时任务相同的聚合规则复现旧任务和导出结果。
 * @param {FrameEvidence[]} frames 任意返回顺序的完整原始帧。
 * @param {Catalog} catalog 任务中的词库。
 * @param {Thresholds} thresholds 当前阈值。
 * @param {Edits} edits 可选人工修改。
 * @returns {ResultCard[]} 可在详情查看原始证据的图鉴结果。
 */
export function deriveResults(frames: FrameEvidence[], catalog: Catalog, thresholds: Thresholds, edits: Edits = {}): ResultCard[] {
  const accumulator = new ResultAccumulator(catalog, thresholds)
  for (const frame of frames) accumulator.add(frame)
  return accumulator.snapshot(edits)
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
