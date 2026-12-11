/** 切换统计图模板，复用预览中的 PNG 进行复制和下载。 */
import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Tab, Tabs } from '@heroui/react'
import { Copy, Download } from 'lucide-react'
import { type PointerEvent, useEffect, useState } from 'react'
import type { CollectionReport } from '../reports/collection'
import { type ReportMark, renderReport, reportTemplates } from '../reports/templates'

/** 弹窗冻结的统计数据与宿主关闭操作。 */
interface ReportProps {
  /** 项目当前导出快照。 */
  data: CollectionReport
  /** 关闭弹窗。 */
  onClose(): void
}

/** 按鼠标在卡片中的位置计算倾角，中心为零，两端各为五度。
 * @param {PointerEvent<HTMLDivElement>} event 未旋转的卡片容器收到的指针事件。
 * @returns {void} 更新预览图使用的旋转角度。
 */
function tiltPreview(event: PointerEvent<HTMLDivElement>): void {
  if (event.pointerType !== 'mouse') return
  const card = event.currentTarget
  const bounds = card.getBoundingClientRect()
  if (!bounds.width || !bounds.height) return

  const x = (event.clientX - bounds.left) / bounds.width - 0.5
  const y = (event.clientY - bounds.top) / bounds.height - 0.5
  card.style.setProperty('--preview-tilt', `rotateX(${-10 * y}deg) rotateY(${10 * x}deg)`)
}

/** 清除鼠标倾角，让图片平滑回到正面。
 * @param {PointerEvent<HTMLDivElement>} event 离开卡片或取消的指针事件。
 * @returns {void} 恢复预览默认样式。
 */
function resetPreviewTilt(event: PointerEvent<HTMLDivElement>): void {
  event.currentTarget.style.removeProperty('--preview-tilt')
}

/** 根据当前配置生成预览，仅开放与当前选择相符的 PNG 操作。
 * @param {ReportProps} props 导出数据和关闭操作。
 * @returns {JSX.Element} 带实时预览的图片导出弹窗。
 */
export function CollectionReportDialog({ data, onClose }: ReportProps) {
  const [template, setTemplate] = useState(reportTemplates[0])
  const [mark, setMark] = useState<ReportMark>('qr')
  const [preview, setPreview] = useState<{
    url: string
    blob: Blob
    template: typeof template
    mark: ReportMark
  }>()
  const [feedback, setFeedback] = useState('')
  const current = preview?.template === template && preview.mark === mark ? preview : undefined

  useEffect(() => {
    let active = true
    setFeedback('')
    renderReport(data, template, mark)
      .then(async (blob) => {
        if (!active) return
        const url = URL.createObjectURL(blob)
        // 先解码再替换当前图，快速切换时及时释放过期的候选图。
        const image = new Image()
        image.src = url
        try {
          await image.decode()
        } catch (error) {
          URL.revokeObjectURL(url)
          throw error
        }
        if (active) setPreview({ url, blob, template, mark })
        else URL.revokeObjectURL(url)
      })
      .catch(() => {
        if (active) setFeedback('生成失败，请切换模板重试。')
      })
    return () => {
      active = false
    }
  }, [data, template, mark])

  // 已展示的图片一直保留到新图接替它，或弹窗关闭。
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview.url)
    },
    [preview],
  )

  /** 在用户点击时写入已经生成的图像，保留浏览器的剪贴板授权手势。
   * @returns {Promise<void>} 在操作区提示结果。
   */
  async function copyImage() {
    if (!current) return
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': current.blob })])
      setFeedback('图片已复制')
    } catch {
      setFeedback('浏览器未允许复制图片，可使用「下载 PNG」。')
    }
  }

  return (
    <Modal isOpen onClose={onClose} size="3xl" scrollBehavior="inside">
      <ModalContent>
        <ModalHeader>导出统计图片</ModalHeader>
        <ModalBody className="gap-4">
          <Tabs
            fullWidth
            aria-label="图片模板"
            selectedKey={template.name}
            onSelectionChange={(key) => {
              const selected = reportTemplates.find((item) => item.name === key)
              if (selected) setTemplate(selected)
            }}
          >
            {reportTemplates.map((item) => (
              <Tab key={item.name} title={item.name} />
            ))}
          </Tabs>
          <div className="flex items-center justify-between gap-3">
            <span className="text-small">图片标识</span>
            <Tabs
              aria-label="图片标识"
              size="sm"
              selectedKey={mark}
              onSelectionChange={(key) => {
                if (key === 'qr' || key === 'logo') setMark(key)
              }}
            >
              <Tab key="qr" title="二维码" />
              <Tab key="logo" title="网站 Logo" />
            </Tabs>
          </div>
          <div className="report-preview-stage relative grid h-[clamp(10rem,54dvh,38rem)] shrink-0 place-items-center overflow-hidden p-3">
            {preview ? (
              <div
                className="report-preview-card"
                onPointerMove={tiltPreview}
                onPointerLeave={resetPreviewTilt}
                onPointerCancel={resetPreviewTilt}
              >
                <img
                  className="rounded-medium"
                  src={preview.url}
                  alt={`${data.name}的图鉴统计图片预览`}
                  draggable={false}
                />
              </div>
            ) : (
              <p role="status" className="text-small">
                {feedback || '正在生成预览…'}
              </p>
            )}
            {feedback && preview && (
              <span
                role="status"
                className="absolute bottom-3 rounded-medium bg-content1 px-3 py-1 text-small shadow-small"
              >
                {feedback}
              </span>
            )}
          </div>
        </ModalBody>
        <ModalFooter className="flex-wrap items-center">
          <Button
            size="sm"
            variant="flat"
            startContent={<Copy size={15} />}
            isDisabled={!current}
            onPress={copyImage}
          >
            复制图片
          </Button>
          <Button
            as="a"
            size="sm"
            color="primary"
            startContent={<Download size={15} />}
            isDisabled={!current}
            href={current?.url}
            download={`${data.name}-${template.name}.png`}
          >
            下载 PNG
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}
