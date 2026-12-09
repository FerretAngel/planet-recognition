/** 用项目图鉴的稳定顺序渲染完整普通网格，收集状态和识别证据独立筛选。 */
import { Button, Input, Tab, Tabs } from '@heroui/react'
import autoAnimate, { type AnimationController } from '@formkit/auto-animate'
import { Images, Minus, Plus, Search } from 'lucide-react'
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isRecognitionCategory, type Catalog, type CatalogItem, type Category } from '../catalog'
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

/** 在同一固定操作栏中展示收集切换及可选的证据入口。
 * @param {ItemProps} props 图鉴数据、本项状态与操作。
 * @returns {JSX.Element} 左图右文的图鉴卡片。
 */
const ItemCard = memo(function ItemCard({ item, category, collected, confidence, pending, toggle, inspect }: ItemProps) {
  return <article aria-label={item.name} data-item-id={item.id}
    className="flex min-w-0 items-stretch gap-3 rounded-large border border-divider bg-content1 p-3 sm:gap-4 sm:p-4">
    <div className="grid w-[clamp(4rem,18vw,6.5rem)] shrink-0 place-items-center rounded-medium bg-default-100">
      <img src={import.meta.env.BASE_URL + item.icon} width="96" height="96" loading="lazy" decoding="async" alt=""
        className={'aspect-square w-full max-w-24 object-contain p-1' + (collected ? '' : ' grayscale')} />
    </div>
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="my-auto min-w-0">
        <h4 className="break-words text-base font-semibold leading-snug sm:text-lg">{item.name}</h4>
        <p className="text-xs leading-relaxed text-default-600 sm:text-small">{category}{item.subcategory && item.subcategory !== category ? ' · ' + item.subcategory : ''}</p>
        {confidence != null && <p className="text-xs leading-relaxed tabular-nums text-default-600 sm:text-small">已识别 · {(confidence * 100).toFixed(2)}%</p>}
      </div>
      <div className="flex gap-1.5">
        <Button size="sm" className={itemAction} variant="flat" disableRipple disableAnimation aria-pressed={collected}
          isDisabled={pending} startContent={collected ? <Minus size={14} /> : <Plus size={14} />}
          onPress={() => toggle(item.id, !collected)}>{collected ? '取消收集' : '收集'}</Button>
        {confidence != null && <Button size="sm" className={itemAction} variant="flat" disableRipple disableAnimation
          startContent={<Images size={14} />} onPress={() => inspect(item.id)}>结果</Button>}
      </div>
    </div>
  </article>
})

/** 每组保持完整的普通 DOM 网格，只为屏幕附近的卡片注册位置动画。
 * @param {{children:ReactNode}} props 当前组按目录顺序排列的卡片。
 * @returns {JSX.Element} 共用页面滚动的网格区块。
 */
function CardGroup({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    let animation: AnimationController | undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) animation ??= autoAnimate(element, { duration: 140, easing: 'ease-out' })
      else { animation?.destroy?.(); animation = undefined }
    }, { rootMargin: '160px 0px' })
    observer.observe(element)
    return () => { observer.disconnect(); animation?.destroy?.() }
  }, [])
  return <div ref={ref} className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-3">{children}</div>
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

const recognitionFilters = [['all', '全部'], ['seen', '已识别'], ['unseen', '未识别']] as const
const collectionFilters = [['all', '全部'], ['collected', '已收集'], ['missing', '未收集']] as const

/** 按来源分类、二级分类、名称和状态筛选项目完整图鉴。
 * @param {BrowserProps} props 目录、结果与项目操作。
 * @returns {JSX.Element} 共用文档滚动的普通网格。
 */
export const ResultBrowser = memo(function ResultBrowser({ catalog, results, collected, pendingIds, onCollect, onInspect }: BrowserProps) {
  const [category, setCategory] = useState<Category>(catalog.categories[0].key)
  const [sub, setSub] = useState('all')
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const search = useDeferredValue(query.trim().toLowerCase())
  const actions = useRef({ onCollect, onInspect })
  useLayoutEffect(() => { actions.current = { onCollect, onInspect } }, [onCollect, onInspect])
  const toggle = useCallback((id: number, next: boolean) => actions.current.onCollect(id, next), [])
  const inspect = useCallback((id: number) => actions.current.onInspect(id), [])
  const names = useMemo(() => new Map(catalog.categories.map(c => [c.key, c.name])), [catalog])
  const manual = !isRecognitionCategory(category)
  const scope = useMemo(() => catalog.items.filter(item => item.category === category), [catalog, category])
  const subcategories = useMemo(() => ['all', ...new Set(scope.map(item => item.subcategory || '其他'))], [scope])
  const rows = useMemo(() => scope.filter(item => {
    if (sub !== 'all' && (item.subcategory || '其他') !== sub) return false
    if (search && !item.name.toLowerCase().includes(search) && !String(item.id).includes(search)) return false
    if (filter === 'all') return true
    if (filter === 'seen' || filter === 'unseen') return isRecognitionCategory(item.category) && (filter === 'seen') === results.has(item.id)
    return collected.has(item.id) === (filter === 'collected')
  }), [scope, sub, search, filter, collected, results])

  const groups = useMemo(() => {
    const grouped = new Map<string, CatalogItem[]>()
    for (const item of rows) {
      const name = item.subcategory || '其他'
      const group = grouped.get(name)
      if (group) group.push(item)
      else grouped.set(name, [item])
    }
    return [...grouped]
  }, [rows])

  return <section className="grid min-w-0 gap-3" aria-label="图鉴清单">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-baseline gap-2 text-xl font-semibold">图鉴结果 <span className="text-small font-normal tabular-nums text-default-600">{rows.length} 项</span></h2>
      <Tabs size="sm" aria-label={manual ? '收集状态' : '识别状态'} selectedKey={filter} onSelectionChange={key => setFilter(String(key))}>
        {(manual ? collectionFilters : recognitionFilters).map(([key, label]) => <Tab key={key} title={label} />)}
      </Tabs>
    </header>
    <Tabs aria-label="图鉴大分类" variant="underlined" selectedKey={category}
      classNames={{ base: 'max-w-full overflow-x-auto', tabList: 'gap-2', tab: 'px-2' }}
      onSelectionChange={key => {
        setCategory(key as Category)
        setSub('all')
        setFilter('all')
      }}>
      {catalog.categories.map(item => <Tab key={item.key} title={item.name} />)}
    </Tabs>
    <div className="flex flex-wrap items-center gap-2">
      <Input size="sm" isClearable className="min-w-32 flex-1" type="search" aria-label="搜索图鉴名称" placeholder="搜索名称或 ID"
        value={query} onClear={() => setQuery('')} onValueChange={setQuery} startContent={<Search size={16} aria-hidden />} />
    </div>
    {manual && <p className="text-small text-default-600">{names.get(category)}支持手动收集。</p>}
    <div className="sticky top-0 z-10 min-w-0 overflow-x-auto bg-default-50 py-2">
      <Tabs size="sm" aria-label="图鉴小分类" selectedKey={sub} onSelectionChange={key => setSub(String(key))}>
        {subcategories.map(name => <Tab key={name} title={name === 'all' ? '全部' : name} />)}
      </Tabs>
    </div>
    <div aria-label="图鉴卡片" className="grid min-w-0 gap-6">
      {groups.map(([name, items]) => <section key={category + ':' + name} data-subcategory={name} className="min-w-0">
        <h3 className="mb-3 text-base font-semibold">{name}</h3>
        <div className="grid gap-3">
          {Array.from({ length: Math.ceil(items.length / 24) }, (_, offset) => <CardGroup key={offset}>
            {items.slice(offset * 24, (offset + 1) * 24).map(item => <ItemCard key={item.id} item={item}
              category={names.get(category) ?? category} collected={collected.has(item.id)}
              confidence={results.get(item.id)?.bestConfidence} pending={pendingIds.has(item.id)} toggle={toggle} inspect={inspect} />)}
          </CardGroup>)}
        </div>
      </section>)}
    </div>
    {!rows.length && <p className="rounded-large border border-divider bg-content1 p-5 text-small text-default-600">没有符合条件的图鉴</p>}
  </section>
})
