/** 在所有业务路由显示真实线程的类别、所属项目和状态，并调整识别核心数。 */
import {
  Button,
  Card,
  CardBody,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Slider,
} from '@heroui/react'
import { Activity, Database, FileUp, ScanText, Workflow } from 'lucide-react'
import { type CSSProperties, useEffect, useState, useSyncExternalStore } from 'react'
import { background } from '../tasks/background'
import { maxWorkers } from '../tasks/settings'

const categories = {
  schedule: { name: '任务调度', Icon: Workflow },
  ocr: { name: '文字识别', Icon: ScanText },
  storage: { name: '项目存储', Icon: Database },
  transfer: { name: '项目导入导出', Icon: FileUp },
}

/** 打开时显示每个实际分配的线程；收回配额的线程会保留到当前帧完成。
 * @returns {JSX.Element|null} 任务入口及线程面板。
 */
export function BackgroundTasks() {
  const { workers, queued } = useSyncExternalStore(background.subscribe, background.snapshot)
  const [error, setError] = useState('')
  const [panelOpen, setPanelOpen] = useState(false)
  const [draft, setDraft] = useState<number>()
  const [pending, setPending] = useState<number>()
  const inline = workers.some((worker) => worker.id === 0 && worker.kind === 'ocr')
  const maximum = inline ? 1 : maxWorkers()
  const limit = background.getBudget()
  const selected = pending ?? draft ?? limit
  const orange = Math.ceil(maximum * 0.7)
  const red = Math.ceil(maximum * 0.9)
  const warning =
    maximum === 1
      ? ''
      : selected >= red
        ? '接近设备上限，识别时设备可能明显卡顿，切换应用也会受影响。'
        : selected >= orange
          ? '高负载，识别期间设备可能卡顿。'
          : ''
  const ocr = workers.filter((worker) => worker.kind === 'ocr')
  const gpu = ocr.filter((worker) => worker.provider === 'webgpu').length
  const cpu = ocr.filter((worker) => worker.provider === 'wasm').length
  const primary = ocr.find((worker) => worker.id <= 1)
  const delta = selected - limit
  // 将颜色边界放在两个可选整数之间，最高一档也有可见的红色区域。
  const trackStyle = {
    '--orange-start': Math.max(0, ((orange - 1.5) / Math.max(1, maximum - 1)) * 100) + '%',
    '--red-start': Math.max(0, ((red - 1.5) / Math.max(1, maximum - 1)) * 100) + '%',
  } as CSSProperties

  /** 结束一次调整，返回仍在运行的任务面板。
   * @returns {void} 清理预览值，让滑块重新显示已保存的设置。
   */
  function closeConfirmation() {
    setPending(undefined)
    setDraft(undefined)
    setPanelOpen(workers.length > 0)
  }

  useEffect(() => {
    if (workers.length) return
    setPanelOpen(false)
    setDraft(undefined)
  }, [workers.length])

  if (!workers.length && pending === undefined) return null
  return (
    <div className="background-tasks">
      <Popover
        placement="top-start"
        offset={10}
        isOpen={panelOpen}
        onOpenChange={(open) => {
          setPanelOpen(open)
          if (!open) setDraft(undefined)
        }}
      >
        <PopoverTrigger>
          <Button
            isIconOnly
            radius="full"
            variant="solid"
            aria-label="查看后台任务"
            className="h-11 w-11 min-w-11 border border-divider bg-content1 text-primary shadow-sm"
          >
            <Activity size={20} aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent aria-label="后台任务详情" className="block w-80 max-w-[calc(100vw-2rem)] p-0">
          <div className="grid gap-3 border-b border-divider px-4 py-3">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-base font-semibold">后台任务</h2>
              <span className="text-tiny tabular-nums text-default-600">
                {gpu} GPU + {cpu} CPU
              </span>
            </div>
            {maximum > 1 ? (
              <div style={trackStyle}>
                <Slider
                  label="推理核心上限"
                  size="sm"
                  minValue={1}
                  maxValue={maximum}
                  step={1}
                  classNames={{ track: 'inference-track', filler: 'opacity-0' }}
                  value={draft ?? limit}
                  onChange={(value) => {
                    if (typeof value === 'number') setDraft(value)
                  }}
                  onChangeEnd={(value) => {
                    setDraft(undefined)
                    if (typeof value !== 'number' || value === limit) return
                    setError('')
                    setPending(value)
                    setPanelOpen(false)
                  }}
                />
                <p className="mt-2 text-tiny text-default-600">最多 {maximum} 个核心，增加的核心使用 CPU。</p>
              </div>
            ) : (
              <p className="text-small">
                {inline ? '当前浏览器仅支持 1 个推理核心' : '此设备可用 1 个推理核心'}
              </p>
            )}
            {warning && <p className="text-tiny font-medium">{warning}</p>}
            {error && (
              <p role="alert" className="text-tiny text-danger">
                {error}
              </p>
            )}
          </div>
          <ul className="grid max-h-[48dvh] gap-2 overflow-y-auto p-3" aria-label="线程状态">
            {workers.map((worker) => {
              const { Icon, name } = categories[worker.kind]
              return (
                <li key={worker.id}>
                  <Card shadow="none" className="bg-default-100">
                    <CardBody className="flex-row items-center gap-3 px-3 py-2">
                      <Icon size={17} className="shrink-0 text-default-600" aria-hidden />
                      <div className="min-w-0 flex-1">
                        <p className="text-small font-medium">
                          {name}
                          {worker.id > 0 && ' ' + worker.id}
                        </p>
                        <p className="truncate text-tiny text-default-600" title={worker.project}>
                          {worker.project || '本机工作区'}
                        </p>
                      </div>
                      {worker.provider && (
                        <span className="text-tiny">{worker.provider === 'webgpu' ? 'GPU' : 'CPU'}</span>
                      )}
                      <span
                        className={
                          'text-tiny ' +
                          (worker.status === '完成后退出' ? 'text-warning-700' : 'text-default-600')
                        }
                      >
                        {worker.status}
                      </span>
                    </CardBody>
                  </Card>
                </li>
              )
            })}
          </ul>
          {queued > 0 && (
            <p className="border-t border-divider px-4 py-2 text-tiny text-default-600">排队中 {queued} 份</p>
          )}
        </PopoverContent>
      </Popover>
      {pending !== undefined && (
        <Modal isOpen onClose={closeConfirmation} placement="auto">
          <ModalContent>
            <ModalHeader>调整推理核心</ModalHeader>
            <ModalBody className="gap-3 text-small">
              <p>
                推理核心上限将从 <strong>{limit}</strong> 调整为 <strong>{pending}</strong>。
              </p>
              <p>
                {primary?.provider === 'wasm'
                  ? `当前使用 CPU 推理，调整后最多使用 ${pending} 个 CPU 核心。`
                  : `首个核心优先使用 GPU，另配 ${pending - 1} 个 CPU 核心。`}
              </p>
              <p>
                {delta > 0 ? '满载时预计增加' : '满载时预计释放'}约{' '}
                <strong>{Math.abs(delta) * 400} MiB</strong> 系统内存。
                {delta > 0
                  ? '按每个新增 CPU 核心约 400 MiB 估算，实际占用因设备和素材而异。'
                  : '正在识别的核心会在完成当前帧后退出。'}
              </p>
              {warning && (
                <p role="alert" className="font-medium">
                  {warning}
                </p>
              )}
            </ModalBody>
            <ModalFooter>
              <Button variant="flat" onPress={closeConfirmation}>
                取消
              </Button>
              <Button
                color="primary"
                onPress={() => {
                  try {
                    background.setBudget(pending)
                    setError('')
                  } catch {
                    setError('推理核心上限保存失败，请重试。')
                  }
                  closeConfirmation()
                }}
              >
                确认调整
              </Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
      )}
    </div>
  )
}
