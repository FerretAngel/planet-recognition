/** 按分类浏览识别证据和任务收集进度，使用行虚拟化控制移动端渲染数量。 */
import { Button, Card, CardBody, Chip, Input, Select, SelectItem, Tab, Tabs } from '@heroui/react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Catalog, CatalogItem } from '../catalog'
import type { ResultCard } from '../tasks/results'

/** 结果和分析共用当前任务的编辑草稿。 */
interface ResultBrowserProps {
  /** 任务绑定的 Wiki 快照。 */
  catalog: Catalog
  /** 当前阈值和人工修改下的结果。 */
  cards: ResultCard[]
  /** 打开已有识别证据或词库条目的详情。 */
  onSelect(card: ResultCard | CatalogItem): void
}

/** 网格中的一项，可以是识别结果或仅存在于完整词库的条目。 */
interface Tile {
  /** 条目在当前列表的稳定键。 */
  key: string
  /** 结果卡片或原图鉴名称。 */
  name: string
  /** 原图、分类和 ID。 */
  item?: CatalogItem
  /** 已关联的证据和草稿。 */
  card?: ResultCard
}

/** 虚拟化的一行内容或一个可折叠的分组标题。 */
type GridRow = { tiles: Tile[] } | { key: string; title: string; count: number }

const labels = { exact: '成功识别', approximate: '模糊识别', uncertain: '不确定', failed: '识别失败' } as const

/** 展示可搜索结果、计数和四类图鉴分析。
 * @param {ResultBrowserProps} props 词库、派生结果与选择回调。
 * @returns {JSX.Element} 可在手机和桌面使用的结果区。
 */
export function ResultBrowser({ catalog, cards, onSelect }: ResultBrowserProps) {
  const [mode, setMode] = useState('results')
  const [category, setCategory] = useState('all')
  const [sub, setSub] = useState('')
  const [query, setQuery] = useState('')
  const [light, setLight] = useState('all')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set(['failed']))
  const [columns, setColumns] = useState(2)
  const viewport = useRef<HTMLDivElement>(null)
  const index = useMemo(() => new Map(catalog.items.map(item => [item.id, item])), [catalog])
  const byId = useMemo(() => new Map(cards.flatMap(card => card.itemId == null ? [] : [[card.itemId, card] as const])), [cards])
  const items = useMemo(() => catalog.items.filter(item => category === 'all' || item.category === category), [catalog, category])
  const subset = items.filter(item => !sub || item.subcategory === sub)
  const litCount = subset.filter(item => byId.get(item.id)?.lit).length
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const measure = () => setColumns(Math.max(2, Math.floor(element.clientWidth / 148)))
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => { viewport.current?.scrollTo({ top: 0 }) }, [mode, category, sub, query, light])
  const rows: GridRow[] = []
  /** 将当前分组按可用列数写入虚拟行。
   * @param {Tile[]} tiles 需要展示的卡片。
   * @returns {void} 写入当前渲染数据。
   */
  function append(tiles: Tile[]) {
    for (let i = 0; i < tiles.length; i += columns) rows.push({ tiles: tiles.slice(i, i + columns) })
  }
  const search = query.trim()
  if (mode === 'results') {
    const matches = cards.filter(card => (category === 'all' || card.category === category) && card.name.includes(search))
    for (const status of Object.keys(labels) as Array<keyof typeof labels>) {
      const group = matches.filter(card => card.status === status)
      if (!group.length) continue
      rows.push({ key: status, title: labels[status], count: group.length })
      if (!collapsed.has(status)) append(group.map(card => ({ key: card.key, name: card.name, card, item: index.get(card.itemId ?? -1) })))
    }
  } else {
    append(subset.filter(item => item.name.includes(search) && (light === 'all' || !!byId.get(item.id)?.lit === (light === 'lit')))
      .map(item => ({ key: String(item.id), name: item.name, item, card: byId.get(item.id) })))
  }
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => viewport.current, overscan: 3,
    estimateSize: i => 'tiles' in rows[i] ? 146 : 48,
    getItemKey: i => { const row = rows[i]; return 'tiles' in row ? row.tiles[0].key : row.key },
  })
  return <section className="grid gap-3" aria-label="图鉴浏览">
    <Tabs aria-label="查看方式" selectedKey={mode} onSelectionChange={key => { setMode(String(key)); setQuery('') }}>
      <Tab key="results" title="识别结果" /><Tab key="analysis" title="图鉴分析" />
    </Tabs>
    <Tabs aria-label="图鉴大分类" variant="underlined" selectedKey={category}
      onSelectionChange={key => { setCategory(String(key)); setSub('') }} classNames={{ base: 'max-w-full overflow-x-auto', tabList: 'gap-3' }}>
      <Tab key="all" title="全部" />{catalog.categories.map(cat => <Tab key={cat.key} title={cat.name} />)}
    </Tabs>
    <Input aria-label="搜索图鉴名称" placeholder="搜索图鉴名称" isClearable onClear={() => setQuery('')}
      value={query} onValueChange={setQuery} startContent={<Search size={17} aria-hidden />} />
    {mode === 'analysis' && <div className="grid gap-3 sm:grid-cols-2">
      <Select label="小分类" selectedKeys={[sub || 'all']} disallowEmptySelection
        onChange={({ target }) => setSub(target.value === 'all' ? '' : target.value)}>
        {['all', ...new Set(items.map(item => item.subcategory))].map(key =>
          <SelectItem key={key}>{key === 'all' ? '全部小类' : key}</SelectItem>)}
      </Select>
      <Select label="点亮状态" selectedKeys={[light]} disallowEmptySelection onChange={({ target }) => setLight(target.value)}>
        <SelectItem key="all">全部</SelectItem><SelectItem key="lit">已点亮</SelectItem><SelectItem key="unlit">未点亮</SelectItem>
      </Select>
      <p className="text-small text-default-600 sm:col-span-2">本次任务已点亮 <strong className="tabular-nums text-foreground">{litCount} / {subset.length}</strong></p>
    </div>}
    <div ref={viewport} className="result-viewport" style={{ height: rows.length ? 'min(65dvh, 690px)' : 84, overflow: 'auto' }}>
      {!rows.length && <p className="rounded-xl bg-default-100 p-4 text-default-600">{search ? '没有匹配的图鉴' : '当前没有符合条件的结果'}</p>}
      <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
        {virtual.getVirtualItems().map(virtualRow => {
          const row = rows[virtualRow.index]
          return <div key={virtualRow.key} ref={virtual.measureElement} data-index={virtualRow.index}
            style={{ position: 'absolute', top: 0, width: '100%', transform: 'translateY(' + virtualRow.start + 'px)' }}>
            {'tiles' in row ? <div className="grid gap-2 px-1 pb-2 pt-1" style={{ gridTemplateColumns: 'repeat(' + columns + ', minmax(0,1fr))' }}>
              {row.tiles.map(tile => <Card key={tile.key} isPressable isHoverable shadow="sm" onPress={() => onSelect((tile.card ?? tile.item)!)}>
                <CardBody className="min-h-36 items-center justify-center gap-1 p-2 text-center">
                {tile.item ? <img src={import.meta.env.BASE_URL + tile.item.icon} alt="" width="56" height="56" loading="lazy" className="object-contain" /> : <span className="grid h-14 place-items-center text-default-500">无匹配</span>}
                <strong className="max-w-full break-words text-small">{tile.name || '空文字'}</strong>
                <span className="text-tiny text-default-600">{tile.card?.lit ? '已点亮' : '未点亮'}{tile.card?.edited ? ' · 已修改' : ''}</span>
                {tile.card && <span className="text-tiny text-default-600">{tile.card.observations.length
                  ? labels[tile.card.status] + ' · ' + Math.round(tile.card.observations[0].line.confidence * 100) + '%'
                  : '人工补录'}</span>}
                </CardBody>
              </Card>)}
            </div> : <Button fullWidth variant="light" className="mb-1 justify-start" aria-expanded={!collapsed.has(row.key)}
              onPress={() => setCollapsed(old => { const next = new Set(old); if (next.has(row.key)) next.delete(row.key); else next.add(row.key); return next })}>
              {collapsed.has(row.key) ? <ChevronRight size={16} /> : <ChevronDown size={16} />}{row.title}<Chip size="sm" variant="flat">{row.count}</Chip>
            </Button>}
          </div>
        })}
      </div>
    </div>
  </section>
}
