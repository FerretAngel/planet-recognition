/** Wiki 手账 JSON 的版本校验，以及 Wiki 专题键和游戏图鉴 ID 之间的转换。 */
import type { Catalog, CatalogItem } from '../catalog'

const kinds = new Set([
  'creatures',
  'cooking',
  'furniture',
  'appearance',
  'crop-variants',
  'flowers',
  'achievement-tiers',
  'affinity',
  'codes',
  'codex',
  'gathering',
  'design-cards',
  'actions',
  'titles',
])

/** 项目复用 Wiki v4 手账字段，包括在本应用中没有编辑入口的数据。 */
export interface Journal {
  /** Wiki 手账格式版本。 */
  version: 4
  /** 上游图鉴数据版本，与手账格式分别演进。 */
  dataVersion?: string
  /** 专题键到已收集字符串 ID 列表。 */
  collected: Record<string, string[]>
  /** 保留 Wiki 的心愿项及其展示信息。 */
  wishlist: Record<string, unknown>[]
  /** 材料制作数量。 */
  craftBag: Record<string, number>
  /** 生物 ID 对应的星级。 */
  creatureStars: Record<string, number>
}

/** 文件导入前用于确认的一致性快照。 */
export interface ImportPreview {
  /** 被比较项目的事务版本。 */
  revision: number
  /** 文件原始格式版本。 */
  version: number
  /** 文件声明的数据来源版本。 */
  dataVersion?: string
  /** 导入后可在当前词库显示的已收集数。 */
  total: number
  /** 将新标记为已收集的条目数。 */
  added: number
  /** 将取消收集的条目数。 */
  removed: number
}

/** 识别可枚举的 JSON 对象。
 * @param {unknown} value 文件中的值。
 * @returns {boolean} 是否为非数组对象。
 */
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 验证 Wiki 支持的两个格式版本并升级为 v4。
 * @param {Blob} file 用户选择的 JSON。
 * @returns {Promise<object>} 校验后的手账及原始格式版本。
 */
export async function readJournal(file: Blob): Promise<{ journal: Journal; version: number }> {
  let raw: unknown
  try {
    raw = JSON.parse(await file.text())
  } catch {
    throw new Error('无法读取手账 JSON 文件')
  }
  if (!record(raw) || typeof raw.version !== 'number') throw new Error('手账缺少格式版本')
  if (raw.version !== 3 && raw.version !== 4) throw new Error(`暂不支持 v${raw.version} 手账`)
  const stars = raw.version === 3 ? {} : raw.creatureStars
  const valid =
    record(raw.collected) &&
    Object.entries(raw.collected).every(
      ([kind, ids]) =>
        kinds.has(kind) &&
        Array.isArray(ids) &&
        ids.every((id) => typeof id === 'string') &&
        new Set(ids).size === ids.length,
    ) &&
    Array.isArray(raw.wishlist) &&
    raw.wishlist.every(
      (w) =>
        record(w) &&
        ['id', 'kind', 'name', 'sub', 'href', 'icon'].every((key) => typeof w[key] === 'string') &&
        kinds.has(String(w.kind)) &&
        /^\/[\w/-]*(?:#[\w%-]+)?$/.test(String(w.href)) &&
        !String(w.href).startsWith('//') &&
        [w.tags, w.tagColors].every(
          (tags) =>
            tags === undefined || (Array.isArray(tags) && tags.every((tag) => typeof tag === 'string')),
        ),
    ) &&
    record(raw.craftBag) &&
    Object.entries(raw.craftBag).every(
      ([id, n]) => /^\d+$/.test(id) && typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
    ) &&
    record(stars) &&
    Object.entries(stars).every(
      ([id, n]) => /^[1-9]\d*$/.test(id) && typeof n === 'number' && [0, 1, 2, 3].includes(n),
    ) &&
    (raw.dataVersion === undefined || typeof raw.dataVersion === 'string')
  if (!valid) throw new Error('手账字段无效或文件不完整')
  return {
    version: raw.version,
    journal: {
      version: 4,
      dataVersion: raw.dataVersion,
      collected: raw.collected,
      wishlist: raw.wishlist,
      craftBag: raw.craftBag,
      creatureStars: stars,
    } as Journal,
  }
}

/** 查找条目的 Wiki 专题键。缺少映射时提示更新资源，避免写错专题 ID。
 * @param {CatalogItem} item 项目词库条目。
 * @returns {[string,string]} Wiki 专题键与该专题使用的 ID。
 */
function journalKey(item: CatalogItem): [string, string] {
  if (!item.journalKey) throw new Error('此项目的图鉴缺少 Wiki 手账映射，请联网更新图鉴后重试')
  return item.journalKey
}

/** 识别 Wiki 手账中的项目图鉴，同时兼容种植专题使用的旧 codex 别名。
 * @param {Journal} journal 已校验的手账。
 * @param {Catalog} catalog 项目词库。
 * @returns {Set<number>} 项目可以显示的收集 ID。
 */
export function journalIds(journal: Journal, catalog: Catalog): Set<number> {
  const groups = new Map(Object.entries(journal.collected).map(([kind, ids]) => [kind, new Set(ids)]))
  const ids = new Set<number>()
  for (const item of catalog.items) {
    const [kind, id] = journalKey(item)
    if (
      groups.get(kind)?.has(id) ||
      ((kind === 'flowers' || kind === 'crop-variants') && groups.get('codex')?.has(String(item.id)))
    )
      ids.add(item.id)
  }
  return ids
}

/** 把当前项目最终收集状态写回手账，保留外部专题和当前词库尚未收录的 ID。
 * @param {Journal|undefined} original 上次导入的完整手账。
 * @param {Catalog} catalog 项目词库。
 * @param {Set<number>} ids 叠加人工决定后的本地收集状态。
 * @returns {Journal} Wiki 可直接导入的 v4 手账。
 */
export function makeJournal(original: Journal | undefined, catalog: Catalog, ids: Set<number>): Journal {
  const groups = new Map(
    Object.entries(original?.collected ?? {}).map(([kind, values]) => [kind, new Set(values)]),
  )
  for (const item of catalog.items) {
    const [kind, id] = journalKey(item)
    if (ids.has(item.id)) {
      const group = groups.get(kind)
      if (group) group.add(id)
      else groups.set(kind, new Set([id]))
    } else {
      groups.get(kind)?.delete(id)
      if (kind === 'flowers' || kind === 'crop-variants') groups.get('codex')?.delete(String(item.id))
    }
  }
  return {
    version: 4,
    dataVersion: catalog.dataVersion ?? original?.dataVersion,
    collected: Object.fromEntries(Array.from(groups, ([kind, values]) => [kind, [...values]])),
    wishlist: original?.wishlist ?? [],
    craftBag: original?.craftBag ?? {},
    creatureStars: original?.creatureStars ?? {},
  }
}
