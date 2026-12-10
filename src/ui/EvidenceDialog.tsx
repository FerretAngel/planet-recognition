/** 复用同一张可见画布，画面解码后再一起切换标注、序号及来源。 */
import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import type { LoadedAsset } from '../projects'
import type { ProjectObservation } from '../tasks/results'
import { getEvidenceFrame } from '../video'

/** 打开时固定顺序的项目证据。 */
interface EvidenceProps {
  /** 图鉴名称。 */
  name: string
  /** 按置信度降序排列的证据。 */
  observations: readonly ProjectObservation[]
  /** 用于定位原件和显示来源的素材。 */
  assets: readonly LoadedAsset[]
  /** 关闭弹窗。 */
  onDismiss(): void
}

/** 一次可以完整展示的切换结果。 */
interface ReadyPicture {
  /** 对应的证据序号。 */
  index: number
  /** 已经缩放并绘好文字框的画面。 */
  image?: HTMLCanvasElement
  /** 缺少原件或解码失败时展示的说明。 */
  message?: string
}

/** 在后台准备新图，保留旧画面直至新结果就绪。
 * @param {EvidenceProps} props 来源素材和打开时的结果快照。
 * @returns {JSX.Element} 可左右切换的只读结果。
 */
export function EvidenceDialog({ name, observations, assets, onDismiss }: EvidenceProps) {
  const [requested, setRequested] = useState(0)
  const [ready, setReady] = useState<ReadyPicture>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const record = observations[requested]
  const asset = assets.find((item) => item.id === record?.assetId)
  const source = asset?.original
  const kind = asset?.kind

  useLayoutEffect(() => {
    if (!record) return
    if (!source) {
      setReady({ index: requested, message: '关联原素材后可查看此画面。' })
      return
    }
    const file = source
    const controller = new AbortController()
    const image = new Image()
    let url: string | undefined
    /** 解码当前请求，对过时请求仅释放资源。
     * @returns {Promise<void>} 完成可见画面的准备。
     */
    async function prepare() {
      let bitmap: ImageBitmap | undefined
      try {
        if (kind === 'video') bitmap = await getEvidenceFrame(file, record.timestampUs, controller.signal)
        else {
          url = URL.createObjectURL(file)
          image.src = url
          await image.decode()
        }
        if (controller.signal.aborted) return
        const width = bitmap?.width ?? image.naturalWidth
        const height = bitmap?.height ?? image.naturalHeight
        const scale = Math.min(1, 960 / Math.max(width, height))
        const buffer = document.createElement('canvas')
        buffer.width = Math.max(1, Math.round(width * scale))
        buffer.height = Math.max(1, Math.round(height * scale))
        const ctx = buffer.getContext('2d')
        if (!ctx) throw new Error('无法绘制证据画面')
        ctx.drawImage(bitmap ?? image, 0, 0, buffer.width, buffer.height)
        const [first, ...points] = record.line.polygon
        if (first) {
          ctx.lineWidth = Math.max(2, buffer.width / 360)
          ctx.strokeStyle = '#0078ff'
          ctx.beginPath()
          ctx.moveTo(first[0] * scale, first[1] * scale)
          for (const [x, y] of points) ctx.lineTo(x * scale, y * scale)
          ctx.closePath()
          ctx.stroke()
        }
        setReady({ index: requested, image: buffer })
      } catch (error) {
        if (!controller.signal.aborted) setReady({ index: requested, message: String(error) })
      } finally {
        bitmap?.close()
        if (url) {
          URL.revokeObjectURL(url)
          url = undefined
        }
      }
    }
    void prepare()
    return () => {
      controller.abort()
      if (url) {
        image.removeAttribute('src')
        URL.revokeObjectURL(url)
        url = undefined
      }
    }
  }, [requested, source, kind, record])

  // 在浏览器绘制前提交新图，此次提交的来源和页码已经与新图一致。
  useLayoutEffect(() => {
    const target = canvas.current
    const picture = ready?.image
    if (!target || !picture) return
    if (target.width !== picture.width) target.width = picture.width
    if (target.height !== picture.height) target.height = picture.height
    const ctx = target.getContext('2d')
    if (ctx) {
      ctx.clearRect(0, 0, target.width, target.height)
      ctx.drawImage(picture, 0, 0)
    }
  }, [ready])

  const index = ready?.index ?? 0
  const shown = observations[index]
  const origin = assets.find((item) => item.id === shown?.assetId)
  const total = observations.length
  return (
    <Modal isOpen onClose={onDismiss} scrollBehavior="inside" size="3xl" placement="auto">
      <ModalContent>
        <ModalHeader>{name} · 识别结果</ModalHeader>
        <ModalBody>
          {shown ? (
            <figure className="grid min-w-0 content-start gap-2" aria-busy={ready?.index !== requested}>
              <div className="grid aspect-video max-h-[55vh] w-full place-items-center overflow-hidden rounded-medium bg-default-100">
                <canvas
                  ref={canvas}
                  aria-label="原始识别画面和文字框"
                  className={ready?.image ? 'h-full min-h-0 w-full object-contain' : 'hidden'}
                />
                {!ready?.image && (
                  <p className="p-3 text-small text-default-600" role="status">
                    {ready?.message ?? '正在读取画面…'}
                  </p>
                )}
              </div>
              <figcaption className="grid min-w-0 gap-1 text-small">
                <strong className="break-all">{origin?.name ?? '来源素材'}</strong>
                <span className="text-default-600">
                  {origin?.kind === 'image'
                    ? '截图'
                    : '第 ' + shown.index + ' 帧 · ' + (shown.timestampUs / 1e6).toFixed(3) + ' 秒'}
                  {' · '}
                  {(shown.line.confidence * 100).toFixed(2)}%
                </span>
                <span className="break-words">{shown.line.text}</span>
              </figcaption>
            </figure>
          ) : (
            <p className="text-small text-default-600">暂无识别结果</p>
          )}
        </ModalBody>
        <ModalFooter className="items-center">
          {total > 0 && (
            <div className="mr-auto flex items-center gap-1">
              {total > 1 && (
                <Button
                  size="sm"
                  isIconOnly
                  variant="flat"
                  aria-label="上一张结果"
                  isDisabled={requested === 0}
                  onPress={() => setRequested((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft size={16} />
                </Button>
              )}
              <span aria-live="polite" className="px-1 text-sm tabular-nums">
                {index + 1} / {total}
              </span>
              {total > 1 && (
                <Button
                  size="sm"
                  isIconOnly
                  variant="flat"
                  aria-label="下一张结果"
                  isDisabled={requested === total - 1}
                  onPress={() => setRequested((i) => Math.min(total - 1, i + 1))}
                >
                  <ChevronRight size={16} />
                </Button>
              )}
            </div>
          )}
          <Button variant="flat" onPress={onDismiss}>
            关闭
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}
