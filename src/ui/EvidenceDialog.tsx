/** 在原始帧上显示 OCR 证据，并将用户确认的图鉴归属和点亮状态交给页面草稿。 */
import { Alert, Autocomplete, AutocompleteItem, Button, Checkbox, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Select, SelectItem } from '@heroui/react'
import { useEffect, useRef, useState } from 'react'
import type { Catalog } from '../catalog'
import type { Observation } from '../tasks/results'
import { getEvidenceFrame } from '../video'

/** 识别详情使用的原始证据和独立草稿。 */
interface EvidenceProps {
  /** 任务对应的完整词库。 */
  catalog: Catalog
  /** 当前结果对应的原始记录，默认记录排第一位。 */
  observations: Observation[]
  /** 用户导入或重新关联的原始视频。 */
  video?: Blob
  /** 当前有效图鉴 ID。 */
  itemId: number | null
  /** 当前最终点亮状态。 */
  lit: boolean
  /** 按任务状态允许编辑。 */
  editable: boolean
  /** 关闭详情。 */
  onDismiss(): void
  /** 应用到当前页面草稿。 */
  onApply(id: number | null, lit: boolean): void
}

/** 显示分类筛选、原帧浏览与最终结果编辑。
 * @param {EvidenceProps} props 制作证据截图的来源和草稿回调。
 * @returns {JSX.Element} 可键盘操作的识别详情弹窗。
 */
export function EvidenceDialog({ catalog, observations, video, itemId, lit, editable, onDismiss, onApply }: EvidenceProps) {
  const original = catalog.items.find(item => item.id === itemId)
  const [category, setCategory] = useState<string>(original?.category ?? '')
  const [sub, setSub] = useState(original?.subcategory ?? '')
  const [id, setId] = useState<number | null>(itemId)
  const [nameQuery, setNameQuery] = useState(original ? original.name + '（' + original.id + '）' : '')
  const [checked, setChecked] = useState(lit)
  const [position, setPosition] = useState(0)
  const [frameMessage, setFrameMessage] = useState('')
  // 让选项弹层留在当前对话框的读屏和键盘焦点范围内。
  const [popoverContainer, setPopoverContainer] = useState<HTMLDivElement | null>(null)
  const popoverProps = { portalContainer: popoverContainer ?? undefined, disableAnimation: true }
  const canvas = useRef<HTMLCanvasElement>(null)
  const observation = observations[position]
  const candidateNames = observation?.line.candidateIds.flatMap(candidate => {
    const item = catalog.items.find(entry => entry.id === candidate)
    return item ? [(catalog.categories.find(group => group.key === item.category)?.name ?? '') + ' · ' + item.name] : []
  }).join(' / ')
  const categoryItems = catalog.items.filter(item => !category || item.category === category)
  const matches = categoryItems.filter(item => !sub || item.subcategory === sub)

  useEffect(() => {
    let cancelled = false
    if (!observation || !video) return
    setFrameMessage('正在读取原始帧…')
    getEvidenceFrame(video, observation.timestampUs).then(image => {
      try {
        if (cancelled || !canvas.current) return
        const element = canvas.current
        element.width = image.width
        element.height = image.height
        const ctx = element.getContext('2d')
        if (!ctx) throw new Error('无法绘制证据画面')
        ctx.drawImage(image, 0, 0)
        const { line } = observation
        const [first, ...rest] = line.polygon
        if (first) {
          ctx.lineWidth = Math.max(2, image.width / 480)
          ctx.strokeStyle = '#006fee'
          ctx.beginPath()
          ctx.moveTo(...first)
          for (const point of rest) ctx.lineTo(...point)
          ctx.closePath()
          ctx.stroke()
          const caption = (candidateNames || line.text) + '  ' + (line.confidence * 100).toFixed(1) + '%'
          ctx.font = Math.max(14, image.width / 65) + 'px sans-serif'
          const w = Math.min(image.width, ctx.measureText(caption).width + 12)
          const x = Math.max(0, Math.min(image.width - w, first[0]))
          const y = Math.max(25, first[1] - 3)
          ctx.fillStyle = '#06386d'
          ctx.fillRect(x, y - 24, w, 24)
          ctx.fillStyle = '#fff'
          ctx.fillText(caption, x + 5, y - 6, w - 10)
        }
        setFrameMessage('')
      } finally {
        image.close()
      }
    }).catch(error => { if (!cancelled) setFrameMessage(String(error)) })
    return () => { cancelled = true }
  }, [candidateNames, observation, video])

  return <Modal isOpen onClose={onDismiss} scrollBehavior="inside" size="5xl" placement="auto">
    <ModalContent>
      <ModalHeader>{original?.name ?? observation?.line.text ?? '图鉴'} · 识别详情</ModalHeader>
      <ModalBody className="grid items-start gap-5 md:grid-cols-[minmax(0,1.4fr)_minmax(16rem,1fr)]">
        <section className="grid min-w-0 gap-3" aria-label="原始识别证据">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">识别证据</h3>
            {observation && <span className="text-small tabular-nums text-default-600">第 {position + 1} / {observations.length} 条</span>}
          </div>
          {observation ? <>
            {video ? <div className="grid gap-1">
              <canvas key={position} ref={canvas} className="max-h-80 w-full rounded-lg bg-default-100 object-contain" aria-label="原始视频帧和文字框" />
              {frameMessage && <p role="status" className="text-small text-default-600">{frameMessage}</p>}
            </div> : <Alert color="warning" description="缺少原始视频，重新关联后可查看截图。" />}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-small tabular-nums">第 {observation.index} 帧 · {(observation.timestampUs / 1e6).toFixed(3)} 秒</span>
              <div className="flex gap-1">
                <Button size="sm" variant="flat" isDisabled={position === 0} onPress={() => setPosition(position - 1)}>上一条</Button>
                <Button size="sm" variant="flat" isDisabled={position + 1 >= observations.length} onPress={() => setPosition(position + 1)}>下一条</Button>
              </div>
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-large bg-default-100 p-3 text-small">
              <dt className="text-default-600">原始文字</dt><dd className="break-words">{observation.line.text || '空文字'}</dd>
              <dt className="text-default-600">文字置信度</dt><dd>{(100 * observation.line.confidence).toFixed(1)}%</dd>
              <dt className="text-default-600">名称匹配</dt><dd>{{ exact: '精确匹配', approximate: '近似匹配', ignored: '已忽略', unmatched: '无匹配' }[observation.line.match]}</dd>
              <dt className="text-default-600">候选图鉴</dt><dd className="break-words">{candidateNames || '无候选'}</dd>
              <dt className="text-default-600">图标颜色</dt><dd>{observation.line.icon
                ? { colored: '彩色', low_saturation: '灰色', uncertain: '不确定' }[observation.line.icon.status] : '无颜色证据'}</dd>
            </dl>
          </> : <p className="text-small text-default-600">此历史结果没有原始帧证据。</p>}
        </section>
        <fieldset className="grid min-w-0 gap-3">
          <legend className="mb-2 font-semibold">最终图鉴</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Select label="大分类" selectedKeys={[category || 'all']} disallowEmptySelection isDisabled={!editable} popoverProps={popoverProps}
              onChange={({ target }) => { setCategory(target.value === 'all' ? '' : target.value); setSub(''); setId(null); setNameQuery('') }}>
              {[{ key: 'all', name: '全部分类' }, ...catalog.categories].map(cat => <SelectItem key={cat.key}>{cat.name}</SelectItem>)}
            </Select>
            <Select label="小分类" selectedKeys={[sub || 'all']} disallowEmptySelection isDisabled={!editable} popoverProps={popoverProps}
              onChange={({ target }) => { setSub(target.value === 'all' ? '' : target.value); setId(null); setNameQuery('') }}>
              {['all', ...new Set(categoryItems.map(item => item.subcategory))].map(key =>
                <SelectItem key={key}>{key === 'all' ? '全部小类' : key}</SelectItem>)}
            </Select>
          </div>
          <Autocomplete key={category + '/' + sub} label="对应图鉴" placeholder="输入图鉴名称或 ID"
            defaultItems={matches} selectedKey={id === null ? null : String(id)} isDisabled={!editable}
            popoverProps={{ ...popoverProps, isNonModal: true }} menuTrigger="input"
            inputValue={nameQuery} onInputChange={text => { setNameQuery(text); if (!text) setId(null) }}
            onClear={() => { setNameQuery(''); setId(null) }}
            onSelectionChange={key => {
              const item = key === null ? undefined : matches.find(entry => entry.id === Number(key))
              setId(item?.id ?? null)
              setNameQuery(item ? item.name + '（' + item.id + '）' : '')
            }}
            isClearable description={id === null ? '未关联图鉴' : undefined}
            clearButtonProps={{ 'aria-label': '清除对应图鉴' }} selectorButtonProps={{ 'aria-label': '展开图鉴选项' }}
            listboxProps={{ emptyContent: '没有匹配的图鉴' }} isVirtualized maxListboxHeight={240} itemHeight={40}>
            {item => <AutocompleteItem key={item.id} textValue={item.name + '（' + item.id + '）'}
              endContent={<span className="text-tiny tabular-nums text-default-500">{item.id}</span>}>{item.name}</AutocompleteItem>}
          </Autocomplete>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Checkbox isDisabled={!editable || id === null} isSelected={id !== null && checked} onValueChange={setChecked}>最终点亮</Checkbox>
            <Button size="sm" variant="light" color="danger" isDisabled={!editable || id === null}
              onPress={() => { setId(null); setNameQuery(''); setChecked(false) }}>排除该结果</Button>
          </div>
        </fieldset>
      </ModalBody>
      <ModalFooter><Button variant="flat" onPress={onDismiss}>关闭</Button>
        {editable && <Button color="primary" onPress={() => onApply(id, id !== null && checked)}>应用修改</Button>}</ModalFooter>
      <div ref={setPopoverContainer} />
    </ModalContent>
  </Modal>
}
