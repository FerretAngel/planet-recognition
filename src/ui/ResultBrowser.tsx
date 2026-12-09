/** 在页面滚动区内浏览已经识别的图鉴，按分类、名称和识别状态筛选证据。 */
import { Button, Card, CardBody, Chip, Input, Select, SelectItem, Tab, Tabs } from '@heroui/react'
import { defaultRangeExtractor, useWindowVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Catalog } from '../catalog'
import type { ResultCard } from '../tasks/results'

/** 识别结果浏览区的输入和详情入口。 */
interface ResultBrowserProps {
  /** 当前任务的版本化图鉴资料。 */
  catalog: Catalog
  /** 已聚合并应用页面草稿的识别结果。 */
  cards: ResultCard[]
  /** 证据详情是否正在显示。 */
  detailOpen: boolean
  /** 查看并校对当前结果。 */
  onSelect(card: ResultCard): void
}

export const resultLabels = { exact: '成功识别', approximate: '模糊识别', uncertain: '不确定', failed: '识别失败' } as const
const statusOptions = { all: '全部状态', ...resultLabels }

/** 使用浏览器窗口虚拟化结果，保留实时更新前已阅读卡片的顺序与焦点。
 * @param {ResultBrowserProps} props 词库、已聚合结果与详情回调。
 * @returns {JSX.Element} 共用页面滚动的结果列表和筛选控件。
 */
export function ResultBrowser({ catalog, cards, detailOpen, onSelect }: ResultBrowserProps) {
  const [category, setCategory] = useState('all')
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const [showFailed, setShowFailed] = useState(false)
  const [margin, setMargin] = useState(0)
  const [columns, setColumns] = useState(1)
  const resizeAnchor = useRef<{ rank: string; top: number } | null>(null)
  const [focused, setFocused] = useState<string>()
  const list = useRef<HTMLDivElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const opened = useRef(false)
  const order = useRef(new Map<string, number>())
  const items = useMemo(() => new Map(catalog.items.map(item => [item.id, item])), [catalog])
  const categories = useMemo(() => new Map(catalog.categories.map(row => [row.key, row.name])), [catalog])
  // 以首次出现的证据来源作为稳定键。改名或合并时沿用最早的槽位，新结果追加到末尾。
  const ordered = useMemo(() => cards.map(card => {
    let rank = Infinity
    for (const key of card.sourceKeys) {
      if (!order.current.has(key)) order.current.set(key, order.current.size)
      rank = Math.min(rank, order.current.get(key)!)
    }
    return { card, rank }
  }).sort((a, b) => a.rank - b.rank), [cards])
  const matches = useMemo(() => ordered.filter(({ card }) => (category === 'all' || card.category === category)
    && (status === 'all' || card.status === status) && card.name.includes(query.trim())), [ordered, category, status, query])
  const failed = useMemo(() => matches.filter(({ card }) => card.status === 'failed').length, [matches])
  const rows = useMemo(() => status === 'all' && !showFailed ? matches.filter(({ card }) => card.status !== 'failed') : matches,
    [matches, status, showFailed])
  const focusedIndex = focused === undefined ? -1 : rows.findIndex(({ card }) => card.sourceKeys.includes(focused))
  const itemKey = useCallback((index: number) => rows[index].rank, [rows])
  const virtual = useWindowVirtualizer({
    count: rows.length, lanes: columns, getItemKey: itemKey, estimateSize: () => 105, overscan: 5, scrollMargin: margin,
    anchorTo: 'end', followOnAppend: false,
    rangeExtractor(range) {
      const visible = defaultRangeExtractor(range)
      if (focusedIndex >= 0 && !visible.includes(focusedIndex)) visible.push(focusedIndex)
      return visible.sort((a, b) => a - b)
    },
  })

  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    let previousTop: number | undefined
    let previousColumns = 1
    /** 重测列表在文档中的偏移；读者位于列表内时保持相同的阅读位置。
     * @returns {void} 更新虚拟列表起点。
     */
    function measure(): void {
      const top = Math.round(element!.getBoundingClientRect().top + window.scrollY)
      const count = Math.max(1, Math.floor(element!.clientWidth / 295))
      if (previousTop !== undefined && (top !== previousTop || count !== previousColumns) && previousTop <= window.scrollY) {
        const delta = top - previousTop
        const visible = [...element!.querySelectorAll<HTMLElement>('[data-rank]')].find(row => row.getBoundingClientRect().bottom > delta)
        if (visible) resizeAnchor.current = { rank: visible.dataset.rank!, top: visible.getBoundingClientRect().top - delta }
      }
      previousTop = top
      previousColumns = count
      setMargin(top)
      setColumns(count)
    }
    measure()
    // 页首控制区、预览和筛选行均可能改变列表的位置，即使列表宽度保持相同。
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    let node: Element | null = element
    while (node?.parentElement && node !== document.body) {
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) observer?.observe(sibling)
      observer?.observe(node.parentElement)
      node = node.parentElement
    }
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [])

  useLayoutEffect(() => {
    const anchor = resizeAnchor.current
    if (!anchor) return
    const index = rows.findIndex(row => String(row.rank) === anchor.rank)
    if (index < 0) { resizeAnchor.current = null; return }
    // 窄屏和宽屏列数不同，使用同一结果的文档坐标恢复断点切换前的阅读位置。
    const start = virtual.measurementsCache[index]?.start
    if (start !== undefined) virtual.scrollToOffset(start - anchor.top)
    const frame = requestAnimationFrame(() => {
      const row = list.current?.querySelector<HTMLElement>('[data-rank="' + anchor.rank + '"]')
      if (row) virtual.scrollToOffset(window.scrollY + row.getBoundingClientRect().top - anchor.top)
      resizeAnchor.current = null
    })
    return () => cancelAnimationFrame(frame)
  }, [columns, margin, rows, virtual])

  useEffect(() => {
    const closed = opened.current && !detailOpen
    opened.current = detailOpen
    if (!closed) return
    // 分类修改可能让触发卡片离开当前筛选结果，给键盘用户保留结果区焦点。
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) {
        const target = focusedIndex < 0 ? null : list.current?.querySelector<HTMLElement>('[data-index="' + focusedIndex + '"] button')
        const fallback = target ?? title.current
        fallback?.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [detailOpen, focusedIndex])

  return <section className="grid min-w-0 gap-4" aria-label="图鉴浏览" style={{ overflowAnchor: 'none' }}>
    <div className="flex items-baseline justify-between gap-3">
      <h2 ref={title} tabIndex={-1} className="text-xl font-semibold">识别结果</h2>
      <span className="text-small tabular-nums text-default-600">{rows.length} 项</span>
    </div>
    <Tabs aria-label="图鉴大分类" variant="underlined" selectedKey={category} onSelectionChange={key => setCategory(String(key))}
      classNames={{ base: 'max-w-full overflow-x-auto', tabList: 'gap-3' }}>
      <Tab key="all" title="全部" />{catalog.categories.map(cat => <Tab key={cat.key} title={cat.name} />)}
    </Tabs>
    <div className="grid grid-cols-[minmax(0,1fr)_7.5rem] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_11rem]">
      <Input aria-label="搜索图鉴名称" placeholder="搜索图鉴名称" isClearable onClear={() => setQuery('')}
        value={query} onValueChange={setQuery} startContent={<Search size={17} aria-hidden />} />
      <Select aria-label="识别状态" selectedKeys={[status]} disallowEmptySelection onChange={event => setStatus(event.target.value)}>
        {Object.entries(statusOptions).map(([key, name]) => <SelectItem key={key}>{name}</SelectItem>)}
      </Select>
    </div>
    {status === 'all' && failed > 0 && <Button className="justify-self-start" size="sm" variant="light" aria-expanded={showFailed}
      startContent={showFailed ? <ChevronDown size={15} /> : <ChevronRight size={15} />} onPress={() => setShowFailed(value => !value)}>
      {showFailed ? '收起' : '展开'}识别失败（{failed}）
    </Button>}
    <div ref={list} className="relative" role="list" aria-label="识别结果列表" style={{ height: virtual.getTotalSize() }}>
      {virtual.getVirtualItems().map(slot => {
        const { card } = rows[slot.index]
        const item = card.itemId === null ? undefined : items.get(card.itemId)
        const confidence = card.bestObservation?.line.confidence
        return <div key={slot.key} ref={virtual.measureElement} data-index={slot.index} data-rank={slot.key} role="listitem"
          aria-setsize={rows.length} aria-posinset={slot.index + 1} className="absolute top-0 pb-2"
          style={{ transform: 'translateY(' + (slot.start - margin) + 'px)', width: 'calc((100% + 8px) / ' + columns + ' - 8px)',
            left: 'calc(' + 100 * slot.lane / columns + '% + ' + 8 * slot.lane / columns + 'px)' }}>
          <Card isPressable isHoverable shadow="sm" className="w-full" onFocus={() => setFocused(card.sourceKeys[0])}
            onPress={() => { setFocused(card.sourceKeys[0]); onSelect(card) }}>
            <CardBody className="flex-row items-center gap-3 p-3 sm:px-4">
              {item ? <img width="48" height="48" src={import.meta.env.BASE_URL + item.icon} alt="" loading="lazy"
                className="size-12 shrink-0 object-contain" /> : <span className="grid size-12 shrink-0 place-items-center text-tiny text-default-500">无匹配</span>}
              <div className="grid min-w-0 flex-1 gap-1 text-left">
                <div className="min-w-0"><strong className="block break-words text-medium">{card.name || '空文字'}</strong>
                  <span className="text-tiny text-default-600">{card.category ? categories.get(card.category) : '分类待定'}{item?.subcategory && ' · ' + item.subcategory}</span>
                </div>
                <span className="text-small text-default-600">{resultLabels[card.status]}{confidence != null && ' · ' + Math.round(confidence * 100) + '%'}</span>
                <div className="flex flex-wrap items-center gap-1">
                  <Chip size="sm" variant="flat" color={card.lit ? 'success' : 'default'}>{card.lit ? '已点亮' : '未点亮'}</Chip>
                  {card.edited && <span className="text-tiny text-default-600">已修改</span>}
                </div>
              </div>
              <ChevronRight size={17} aria-hidden className="shrink-0 text-default-500" />
            </CardBody>
          </Card>
        </div>
      })}
    </div>
    {!rows.length && <p className="rounded-large bg-content1 p-4 text-small text-default-600">
      {matches.length ? '识别失败结果已折叠' : cards.length ? '没有符合筛选条件的结果' : '暂无识别结果'}
    </p>}
  </section>
}
