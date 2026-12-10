/** 用项目图鉴的稳定顺序渲染随页面滚动的虚拟网格，收集状态和识别证据独立筛选。 */
import { Button, Input, Tab, Tabs } from '@heroui/react'
import { useWindowVirtualizer } from '@tanstack/react-virtual'
import { ArrowUpRight, Images, Minus, Plus, Search } from 'lucide-react'
import { memo, useCallback, useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Catalog, CatalogItem, Category } from '../catalog'
import type { ProjectItemResult } from '../tasks/results'

/** 图鉴卡片仅接收与自身展示有关的标量，正在运行的队列更新不会重绘整组卡片。 */
interface ItemProps {
  /** Wiki 图鉴条目。 */
  item: CatalogItem
  /** 父分类显示名。 */
  category: string
  /** 叠加项目人工决定后的收集状态。 */
  collected: boolean
  /** 最高分证据的文字置信度。 */
  confidence?: number
  /** 当前图鉴的人工决定是否正在落盘。 */
  pending: boolean
  /** 修改该图鉴的项目级收集状态。 */
  toggle(id: number, value: boolean): void
  /** 查看该图鉴证据。 */
  inspect(id: number): void
}

const itemAction = 'h-8 min-w-0 flex-1 gap-1 rounded-medium px-1 text-xs sm:text-small'

// 个别变体仅收录在总表中，木材「竹子」与树木共用名称。
const wikiSections = new Map<number, [string, string]>([
  [56203, ['雏菊', '淡粉雏菊株']],
  [56220, ['花卉图鉴', '雾绒紫罗兰株']],
  [56243, ['大花马齿苋', '绮霞大花马齿苋株']],
  [30109, ['杂物', '从竹子上掉落的一节竹子']],
])

/** 在同一固定操作栏中展示收集切换及可选的证据入口。
 * @param {ItemProps} props 图鉴数据、本项状态与操作。
 * @returns {JSX.Element} 左图右文的图鉴卡片。
 */
const ItemCard = memo(function ItemCard({
  item,
  category,
  collected,
  confidence,
  pending,
  toggle,
  inspect,
}: ItemProps) {
  const section = wikiSections.get(item.id)
  const wikiUrl =
    'https://wiki.biligame.com/xbgd/' +
    encodeURIComponent(section?.[0] ?? item.name) +
    (section ? '#:~:text=' + encodeURIComponent(section[1]) : '')
  return (
    <article
      aria-label={item.name}
      data-item-id={item.id}
      className="flex min-w-0 items-stretch gap-3 rounded-large border border-divider bg-content1 p-3 sm:gap-4 sm:p-4"
    >
      <div className="grid w-[clamp(4rem,18vw,6.5rem)] shrink-0 place-items-center rounded-medium bg-default-100">
        <img
          src={import.meta.env.BASE_URL + item.icon}
          width="96"
          height="96"
          loading="lazy"
          decoding="async"
          alt=""
          className={'aspect-square w-full max-w-24 object-contain p-1' + (collected ? '' : ' grayscale')}
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="my-auto min-w-0">
          <div className="flex items-start justify-between gap-2">
            <h4 className="min-w-0 break-words text-base font-semibold leading-snug sm:text-lg">
              {item.name}
            </h4>
            <a
              className="inline-flex min-h-6 shrink-0 items-center gap-0.5 rounded-small text-xs text-default-600 hover:underline focus-visible:outline-primary"
              href={wikiUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={item.name + '的 BWIKI 词条（新标签页）'}
            >
              BWIKI <ArrowUpRight size={12} aria-hidden />
            </a>
          </div>
          <p className="text-xs leading-relaxed text-default-600 sm:text-small">
            {category}
            {item.subcategory && item.subcategory !== category ? ' · ' + item.subcategory : ''}
          </p>
          {confidence != null && (
            <p className="text-xs leading-relaxed tabular-nums text-default-600 sm:text-small">
              已识别 · {(confidence * 100).toFixed(2)}%
            </p>
          )}
        </div>
        <div className="flex gap-1.5">
          <Button
            size="sm"
            className={itemAction}
            variant="flat"
            disableRipple
            disableAnimation
            aria-pressed={collected}
            isDisabled={pending}
            startContent={collected ? <Minus size={14} /> : <Plus size={14} />}
            onPress={() => toggle(item.id, !collected)}
          >
            {collected ? '取消收集' : '收集'}
          </Button>
          {confidence != null && (
            <Button
              size="sm"
              className={itemAction}
              variant="flat"
              disableRipple
              disableAnimation
              startContent={<Images size={14} />}
              onPress={() => inspect(item.id)}
            >
              结果
            </Button>
          )}
        </div>
      </div>
    </article>
  )
})

/** 虚拟网格中的分组标题，小分类始终归属于一个大分类。 */
interface CatalogHeading {
  /** Wiki 大分类键。 */
  category: Category
  /** 小分类标题，省略时渲染大分类标题。 */
  subcategory?: string
}

/** 共用页面的滚动位置，按实际列数排列分组标题与卡片行。
 * @param {CatalogItem[]} items 筛选后的图鉴，使用目录中的稳定顺序。
 * @param {Catalog['categories']} categories 用于排序的目录大分类。
 * @param {boolean} showCategories 是否同时展示大分类标题。
 * @param {string} selection 标识用户所选分类、状态和搜索词。
 * @returns {object} 渲染窗口、布局行及定位列表和吸顶标签的引用。
 */
function useCatalogWindow(
  items: CatalogItem[],
  categories: Catalog['categories'],
  showCategories: boolean,
  selection: string,
) {
  const list = useRef<HTMLElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ columns: 1, top: 0 })
  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    /** 读取 CSS 网格的实际列数，并取得列表起点在文档中的位置。
     * @returns {void} 尺寸或上方素材占用改变时同步虚拟窗口。
     */
    const measure = () => {
      const columns = getComputedStyle(element).gridTemplateColumns.split(' ').length
      const top = element.getBoundingClientRect().top + window.scrollY
      setLayout((previous) =>
        previous.columns === columns && previous.top === top ? previous : { columns, top },
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    observer.observe(element.closest('main') ?? document.body)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])

  const lines = useMemo(() => {
    const groups = new Map(categories.map(({ key }) => [key, new Map<string, CatalogItem[]>()]))
    for (const item of items) {
      const subgroups = groups.get(item.category)
      if (!subgroups) continue
      const name = item.subcategory || '其他'
      const group = subgroups.get(name)
      if (group) group.push(item)
      else subgroups.set(name, [item])
    }
    // 按目录顺序输出非空分组，保留不同大分类下的同名小分类。
    const lines: Array<CatalogHeading | CatalogItem[]> = []
    for (const [category, subgroups] of groups) {
      if (!subgroups.size) continue
      if (showCategories) lines.push({ category })
      for (const [subcategory, group] of subgroups) {
        lines.push({ category, subcategory })
        for (let i = 0; i < group.length; i += layout.columns) lines.push(group.slice(i, i + layout.columns))
      }
    }
    return lines
  }, [items, categories, showCategories, layout.columns])
  const getItemKey = useCallback(
    (index: number) => {
      const line = lines[index]
      return Array.isArray(line)
        ? line.map((item) => item.id).join(',')
        : line.category + ':' + (line.subcategory ?? '')
    },
    [lines],
  )
  const viewport = useWindowVirtualizer({
    count: lines.length,
    getItemKey,
    scrollMargin: layout.top,
    gap: 12,
    overscan: 4,
    estimateSize: (index) => (Array.isArray(lines[index]) ? 132 : 28),
  })
  const previousSelection = useRef(selection)
  useLayoutEffect(() => {
    if (selection === previousSelection.current || !list.current) return
    previousSelection.current = selection
    // 用户在列表深处切换筛选时回到首行，已经看得到首行时保留页面位置。
    const offset = list.current.getBoundingClientRect().top - (tabs.current?.offsetHeight ?? 0)
    if (offset < 0) window.scrollBy(0, offset)
  }, [selection])
  return { list, tabs, lines, viewport }
}

/** 完整目录、项目识别证据及即时保存接口。 */
interface BrowserProps {
  /** 项目实际引用的数据版本。 */
  catalog: Catalog
  /** 含可归属证据的条目。 */
  results: ReadonlyMap<number, ProjectItemResult>
  /** 应用人工决定后的收集清单。 */
  collected: ReadonlySet<number>
  /** 等待人工决定写入的图鉴。 */
  pendingIds: ReadonlySet<number>
  /** 在当前项目保存单个收集决定。 */
  onCollect(id: number, value: boolean): void
  /** 打开当前证据快照。 */
  onInspect(id: number): void
}

const recognitionFilters = [
  ['all', '全部'],
  ['seen', '已识别'],
  ['unseen', '未识别'],
] as const
const collectionFilters = [...recognitionFilters, ['collected', '已收集'], ['missing', '未收集']] as const

/** 按来源分类、二级分类、名称和状态筛选项目完整图鉴。
 * @param {BrowserProps} props 目录、结果与项目操作。
 * @returns {JSX.Element} 按页面可视范围渲染的图鉴网格。
 */
export const ResultBrowser = memo(function ResultBrowser({
  catalog,
  results,
  collected,
  pendingIds,
  onCollect,
  onInspect,
}: BrowserProps) {
  const [category, setCategory] = useState<Category | 'all'>('all')
  const [sub, setSub] = useState('all')
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const search = useDeferredValue(query.trim().toLowerCase())
  const actions = useRef({ onCollect, onInspect })
  useLayoutEffect(() => {
    actions.current = { onCollect, onInspect }
  }, [onCollect, onInspect])
  const toggle = useCallback((id: number, next: boolean) => actions.current.onCollect(id, next), [])
  const inspect = useCallback((id: number) => actions.current.onInspect(id), [])
  const names = useMemo(() => new Map(catalog.categories.map((c) => [c.key, c.name])), [catalog])
  const allCategories = category === 'all'
  const filters =
    allCategories || category === 'furniture' || category === 'appearance'
      ? collectionFilters
      : recognitionFilters
  const scope = useMemo(
    () => (category === 'all' ? catalog.items : catalog.items.filter((item) => item.category === category)),
    [catalog, category],
  )
  const subcategories = useMemo(
    () => (allCategories ? [] : ['all', ...new Set(scope.map((item) => item.subcategory || '其他'))]),
    [allCategories, scope],
  )
  const rows = useMemo(
    () =>
      scope.filter((item) => {
        if (sub !== 'all' && (item.subcategory || '其他') !== sub) return false
        if (search && !item.name.toLowerCase().includes(search) && !String(item.id).includes(search))
          return false
        if (filter === 'all') return true
        if (filter === 'seen' || filter === 'unseen') return (filter === 'seen') === results.has(item.id)
        return collected.has(item.id) === (filter === 'collected')
      }),
    [scope, sub, search, filter, collected, results],
  )

  const selection = JSON.stringify([category, sub, filter, search])
  const { list, tabs, lines, viewport } = useCatalogWindow(rows, catalog.categories, allCategories, selection)

  return (
    <section className="grid min-w-0 gap-3" aria-label="图鉴清单">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-baseline gap-2 text-xl font-semibold">
          图鉴结果{' '}
          <span className="text-small font-normal tabular-nums text-default-600">{rows.length} 项</span>
        </h2>
        <Tabs
          size="sm"
          aria-label="图鉴状态"
          classNames={{ base: 'max-w-full overflow-x-auto' }}
          selectedKey={filter}
          onSelectionChange={(key) => setFilter(String(key))}
        >
          {filters.map(([key, label]) => (
            <Tab key={key} title={label} />
          ))}
        </Tabs>
      </header>
      <Tabs
        aria-label="图鉴大分类"
        variant="underlined"
        selectedKey={category}
        classNames={{ base: 'max-w-full overflow-x-auto', tabList: 'gap-2', tab: 'px-2' }}
        onSelectionChange={(key) => {
          setCategory(key as Category | 'all')
          setSub('all')
          setFilter('all')
        }}
      >
        <Tab key="all" title="全部" />
        {catalog.categories.map((item) => (
          <Tab key={item.key} title={item.name} />
        ))}
      </Tabs>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          size="sm"
          isClearable
          className="min-w-32 flex-1"
          type="search"
          aria-label="搜索图鉴名称"
          placeholder="搜索名称或 ID"
          value={query}
          onClear={() => setQuery('')}
          onValueChange={setQuery}
          startContent={<Search size={16} aria-hidden />}
        />
      </div>
      {!allCategories && (
        <div ref={tabs} className="sticky top-0 z-10 min-w-0 overflow-x-auto bg-default-50 py-2">
          <Tabs
            size="sm"
            aria-label="图鉴小分类"
            selectedKey={sub}
            onSelectionChange={(key) => setSub(String(key))}
          >
            {subcategories.map((name) => (
              <Tab key={name} title={name === 'all' ? '全部' : name} />
            ))}
          </Tabs>
        </div>
      )}
      <section
        ref={list}
        aria-label="图鉴卡片"
        className="catalog-grid relative min-w-0"
        style={{ height: viewport.getTotalSize(), overflowAnchor: 'none' }}
      >
        <div key={selection} className="catalog-filter-results">
          {viewport.getVirtualItems().map((row) => {
            const line = lines[row.index]
            return (
              <div
                key={row.key}
                ref={viewport.measureElement}
                data-index={row.index}
                className="catalog-grid absolute inset-x-0 top-0 min-w-0"
                style={{ transform: `translateY(${row.start - viewport.options.scrollMargin}px)` }}
              >
                {Array.isArray(line) ? (
                  line.map((item) => (
                    <ItemCard
                      key={item.id}
                      item={item}
                      category={names.get(item.category) ?? item.category}
                      collected={collected.has(item.id)}
                      confidence={results.get(item.id)?.bestConfidence}
                      pending={pendingIds.has(item.id)}
                      toggle={toggle}
                      inspect={inspect}
                    />
                  ))
                ) : line.subcategory ? (
                  <h4 data-subcategory={line.subcategory} className="col-span-full text-base font-semibold">
                    {line.subcategory}
                  </h4>
                ) : (
                  <h3 className="col-span-full text-lg font-semibold">{names.get(line.category)}</h3>
                )}
              </div>
            )
          })}
        </div>
      </section>
      {!rows.length && (
        <p className="rounded-large border border-divider bg-content1 p-5 text-small text-default-600">
          没有符合条件的图鉴
        </p>
      )}
    </section>
  )
})
