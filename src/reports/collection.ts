/** 为所有图片模板生成相同的项目资料、分类计数和导出日期。 */
import type { Catalog, Category } from '../catalog'
import type { ProjectProfile } from '../projects/profile'

/** 每个分类使用固定项目快照的分母。 */
interface CategoryProgress {
  /** 中文分类名。 */
  name: string
  /** 模板中用于匹配内嵌图标的稳定分类键。 */
  key: Category
  /** 最终已收集数。 */
  collected: number
  /** 分类条目数。 */
  total: number
}

/** 用户打开导出弹窗时的统计快照。 */
export interface CollectionReport {
  /** 图片标题。 */
  name: string
  /** 已填写的元数据标签和值。 */
  metadata: [string, string][]
  /** 所有分类的已收集数。 */
  collected: number
  /** 所有分类的条目数。 */
  total: number
  /** 目录顺序的分类统计。 */
  categories: CategoryProgress[]
  /** 用户本地的日期。 */
  date: string
}

/** 按项目目录聚合一次，所有模板复用这份快照。
 * @param {ProjectProfile} profile 项目资料。
 * @param {Catalog} catalog 项目固定的词库。
 * @param {ReadonlySet<number>} collected 已叠加人工修改的收集集合。
 * @returns {CollectionReport} 已过滤空字段的分享图片数据。
 */
export function buildReport(
  profile: ProjectProfile,
  catalog: Catalog,
  collected: ReadonlySet<number>,
): CollectionReport {
  const groups = new Map(
    catalog.categories.map(({ key, name }) => [key, { key, name, collected: 0, total: 0 }]),
  )
  let count = 0
  for (const item of catalog.items) {
    const group = groups.get(item.category)
    if (!group) throw new Error(`图鉴缺少分类：${item.category}`)
    group.total++
    if (collected.has(item.id)) {
      group.collected++
      count++
    }
  }
  const fields = [
    ['初始星系', profile.galaxy],
    ['初始花种', profile.flower],
    ['UID', profile.uid],
    ['星空码', profile.starCode],
  ]
  return {
    name: profile.name,
    metadata: fields.filter((field): field is [string, string] => !!field[1]),
    total: catalog.items.length,
    collected: count,
    categories: [...groups.values()],
    date: new Intl.DateTimeFormat('sv-SE').format(new Date()),
  }
}
