/** 在原始帧上显示 OCR 证据，并将用户确认的图鉴归属和点亮状态交给页面草稿。 */
import { Alert, Autocomplete, AutocompleteItem, Button, Checkbox, Divider, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Select, SelectItem } from '@heroui/react'
import { useEffect, useRef, useState } from 'react'
import type { Catalog } from '../catalog'
import type { LineEvidence } from '../recognition/types'
import { getEvidenceFrame } from '../video'

/** 一条可在原视频中定位的识别证据。 */
export interface Observation {
  /** 显示顺序帧号，从 0 开始。 */
  index: number
  /** 显示时间戳，微秒。 */
  timestampUs: number
  /** 当前文字及匹配结果。 */
  line: LineEvidence
}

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
          const items = line.candidateIds.map(candidate => catalog.items.find(item => item.id === candidate)).filter(item => !!item)
          const descriptions = items.map(item => (catalog.categories.find(cat => cat.key === item.category)?.name ?? '') + ' · ' + item.name)
          const caption = (descriptions.join(' / ') || line.text) + '  ' + (line.confidence * 100).toFixed(1) + '%'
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
  }, [catalog, observation, video])

  return <Modal isOpen onClose={onDismiss} scrollBehavior="inside" size="3xl" placement="auto">
    <ModalContent>
      <ModalHeader>{original?.name ?? observation?.line.text ?? '图鉴'} · 识别详情</ModalHeader>
      <ModalBody className="gap-4">
        {observation && <>
          {video ? <><canvas ref={canvas} className="w-full rounded-lg" aria-label="原始视频帧和文字框" />
            {frameMessage && <p role="status" className="text-small text-default-600">{frameMessage}</p>}</>
            : <Alert color="warning" description="缺少原始视频，重新关联后可查看截图。" />}
          <div className="flex items-center justify-between gap-2">
            <Button size="sm" variant="flat" isDisabled={position === 0} onPress={() => setPosition(position - 1)}>上一条</Button>
            <span className="text-small tabular-nums text-default-600">{position + 1} / {observations.length}</span>
            <Button size="sm" variant="flat" isDisabled={position + 1 >= observations.length} onPress={() => setPosition(position + 1)}>下一条</Button>
          </div>
          <p>第 {observation.index} 帧 · {(observation.timestampUs / 1e6).toFixed(3)} 秒 · OCR「{observation.line.text}」 · {(100 * observation.line.confidence).toFixed(1)}%</p>
          {observation.line.icon && <p className="text-small text-default-600">图标颜色：{{ colored: '彩色', low_saturation: '灰色', uncertain: '不确定' }[observation.line.icon.status]}</p>}
          <Divider />
        </>}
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
          <Checkbox isDisabled={!editable || id === null} isSelected={id !== null && checked} onValueChange={setChecked}>最终点亮</Checkbox>
        </fieldset>
      </ModalBody>
      <ModalFooter><Button variant="flat" onPress={onDismiss}>关闭</Button>
        {editable && <Button color="primary" onPress={() => onApply(id, id !== null && checked)}>应用修改</Button>}</ModalFooter>
      <div ref={setPopoverContainer} />
    </ModalContent>
  </Modal>
}
