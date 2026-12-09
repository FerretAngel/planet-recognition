/** 汇总一个项目各素材的独立识别证据；自动收集与用户的收集决定分别保存。 */
import { recognitionCatalog, type Catalog, type Category } from '../catalog'
import type { FrameEvidence, LineEvidence } from '../recognition/types'
import { validThresholds, type Thresholds } from './settings'

/** 保留原图或视频位置的项目证据。 */
export interface ProjectObservation {
  /** 所属素材的 ID，区分不同视频的同一帧号。 */
  assetId: string
  /** 帧号，截图固定为零。 */
  index: number
  /** 素材内显示时间，单位微秒。 */
  timestampUs: number
  /** 框的位置、识别文字、颜色和置信度。 */
  line: LineEvidence
}

/** 单张卡片的证据摘要，人工操作独立于此摘要。 */
export interface ProjectItemResult {
  /** 已接受文字证据中的最高 OCR 置信度。 */
  bestConfidence: number
  /** 至少有一次高置信、唯一匹配且可靠彩色的证据。 */
  autoCollected: boolean
  /** 调用时按置信度展开当前快照的证据。 */
  observations: ProjectObservation[]
}

/** 确定证据查看顺序，消除工作线程回包时序的影响。
 * @param {ProjectObservation} a 第一项。
 * @param {ProjectObservation} b 第二项。
 * @returns {number} 排序差。
 */
function compareEvidence(a: ProjectObservation, b: ProjectObservation): number {
  return b.line.confidence - a.line.confidence
    || Number(b.line.match === 'exact') - Number(a.line.match === 'exact')
    || a.assetId.localeCompare(b.assetId)
    || a.index - b.index
    || (a.line.polygon[0]?.[1] ?? 0) - (b.line.polygon[0]?.[1] ?? 0)
    || (a.line.polygon[0]?.[0] ?? 0) - (b.line.polygon[0]?.[0] ?? 0)
}

/** 递增维护项目原始证据，读取者可保留当时的列表快照。 */
export class ProjectResultIndex {
  private readonly categories: Map<string, Category | 'excluded'>
  private readonly byId: Map<number, Category>
  private readonly records = new Map<number, ProjectObservation[]>()
  private readonly cards = new Map<number, ProjectItemResult>()

  /** 限定自动识别的类别与条目。
   * @param {Catalog} catalog 项目创建时的词库。
   */
  constructor(catalog: Catalog) {
    const supported = recognitionCatalog(catalog)
    this.categories = new Map(supported.categories.map(category => [category.name, category.key]))
    this.categories.set('家具', 'excluded')
    this.categories.set('服饰', 'excluded')
    this.byId = new Map(supported.items.map(item => [item.id, item.category]))
  }

  /** 按素材的设置接受当前帧的唯一匹配；同名和无归属证据继续保存在素材原始记录。
   * @param {string} assetId 当前素材。
   * @param {FrameEvidence} frame 原始帧。
   * @param {Thresholds} thresholds 当前素材的识别阈值。
   * @param {ReadonlySet<number>} [saved] 已保存的独立收集结果，新帧省略此项。
   * @returns {boolean} 是否追加了可用于图鉴卡片的证据。
   */
  add(assetId: string, frame: FrameEvidence, thresholds: Thresholds, saved?: ReadonlySet<number>): boolean {
    if (!validThresholds(thresholds)) throw new Error('结果阈值无效')
    const titles = new Set<Category | 'excluded'>()
    for (const line of frame.lines) {
      if (line.normalized === '万象收藏') return false
      const progress = /^(.*?)(\d+)[/⁄∕](\d+)$/u.exec(line.normalized)
      const title = progress && +progress[3] > 0 && +progress[2] <= +progress[3] ? progress[1] : line.normalized
      const page = this.categories.get(title)
      if (page) titles.add(page)
    }
    const page = titles.values().next().value
    if (titles.size > 1 || page === 'excluded') return false
    let changed = false
    for (const line of frame.lines) {
      if (line.confidence <= thresholds.low || (line.match !== 'exact' && line.match !== 'approximate')) continue
      const candidates = line.candidateIds.filter(id => this.byId.has(id) && (!page || this.byId.get(id) === page))
      if (candidates.length !== 1) continue
      const id = candidates[0]
      let items = this.records.get(id)
      if (!items) {
        items = []
        this.records.set(id, items)
      }
      const length = items.push({ assetId, index: frame.index, timestampUs: frame.timestampUs, line })
      const previous = this.cards.get(id)
      const list = items
      let sorted: ProjectObservation[] | undefined
      this.cards.set(id, {
        bestConfidence: Math.max(previous?.bestConfidence ?? 0, line.confidence),
        autoCollected: previous?.autoCollected === true || (saved?.has(id) ?? (line.confidence > thresholds.high && line.icon?.status === 'colored')),
        /** 只对用户打开的卡片复制、排序，后续帧不会改变打开时的证据。
         * @returns {ProjectObservation[]} 该次快照的证据。
         */
        get observations() {
          return sorted ??= list.slice(0, length).sort(compareEvidence)
        },
      })
      changed = true
    }
    return changed
  }

  /** 发布各条目的轻量快照，原始图像按需读取。
   * @returns {ReadonlyMap<number, ProjectItemResult>} 带有证据的图鉴 ID 与摘要。
   */
  snapshot(): ReadonlyMap<number, ProjectItemResult> {
    return new Map(this.cards)
  }
}

/** 计算一批原始帧可以自动收集的条目，供存储统计与算法验收复用。
 * @param {FrameEvidence[]} frames 一份素材的原始帧。
 * @param {Catalog} catalog 该素材所属项目的词库。
 * @param {Thresholds} thresholds 本素材设置。
 * @returns {{itemId:number,lit:boolean}[]} 匹配到的图鉴与自动收集值。
 */
export function deriveResults(frames: FrameEvidence[], catalog: Catalog, thresholds: Thresholds) {
  const index = new ProjectResultIndex(catalog)
  for (const frame of frames) index.add('', frame, thresholds)
  return Array.from(index.snapshot(), ([itemId, result]) => ({ itemId, lit: result.autoCollected }))
}

/** 生成当前项目收集图鉴的交换清单，包含手动确认的家具与服饰。
 * @param {{itemId:number,lit:boolean}[]} cards 叠加人工选择后的卡片。
 * @param {Catalog} catalog 项目图鉴快照。
 * @returns {object} 按 ID 排序的收集清单。
 */
export function exportLit(cards: Array<{ itemId: number; lit: boolean }>, catalog: Catalog) {
  const ids = new Set(cards.filter(card => card.lit).map(card => card.itemId))
  const labels = new Map(catalog.categories.map(category => [category.key, category.name]))
  return {
    version: 1,
    items: catalog.items.filter(item => ids.has(item.id))
      .map(({ id, name, category, subcategory }) => ({ id, name, category: labels.get(category)!, subcategory }))
      .sort((a, b) => a.id - b.id),
  }
}
