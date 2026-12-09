/** 在所有业务路由显示真实线程的类别、所属项目和状态，并调整页面的总配额。 */
import { Button, Card, CardBody, Popover, PopoverContent, PopoverTrigger, Slider } from '@heroui/react'
import { Activity, Database, FileUp, ScanText, Workflow } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { background } from '../tasks/background'
import { maxWorkers } from '../tasks/settings'

const categories = {
  schedule: {name:'任务调度', Icon:Workflow},
  ocr: {name:'文字识别', Icon:ScanText},
  storage: {name:'项目存储', Icon:Database},
  transfer: {name:'项目导入导出', Icon:FileUp},
}

/** 打开时显示每个实际分配的线程；收回配额的线程会保留到当前帧完成。
 * @returns {JSX.Element|null} 任务入口及线程面板。
 */
export function BackgroundTasks() {
  const { workers, queued } = useSyncExternalStore(background.subscribe, background.snapshot)
  const [error, setError] = useState('')
  if (!workers.length) return null
  const maximum = maxWorkers()
  const limit = background.getBudget()
  return <div className="background-tasks">
    <Popover placement="top-start" offset={10}>
      <PopoverTrigger><Button isIconOnly radius="full" variant="solid" aria-label="查看后台任务"
        className="h-11 w-11 min-w-11 border border-divider bg-content1 text-primary shadow-sm">
        <Activity size={20} aria-hidden />
      </Button></PopoverTrigger>
      <PopoverContent aria-label="后台任务详情" className="block w-80 max-w-[calc(100vw-2rem)] p-0">
        <div className="grid gap-3 border-b border-divider px-4 py-3">
          <div className="flex items-baseline justify-between gap-2"><h2 className="text-base font-semibold">后台任务</h2>
            <span className="text-tiny tabular-nums text-default-600">已分配 {workers.length} / 上限 {limit}</span></div>
          <Slider label="线程上限" size="sm" minValue={Math.min(2, maximum)} maxValue={maximum}
            step={1} defaultValue={limit} isDisabled={maximum <= 2}
            onChangeEnd={value => {
              if (typeof value !== 'number') return
              try { background.setBudget(value); setError('') }
              catch { setError('线程上限保存失败，请重试。') }
            }} />
          {maximum === 1 && <p className="text-tiny text-default-600">设备仅支持 1 个线程</p>}
          {error && <p role="alert" className="text-tiny text-danger">{error}</p>}
        </div>
        <ul className="grid max-h-[48dvh] gap-2 overflow-y-auto p-3" aria-label="线程状态">
          {workers.map(worker => {
            const { Icon, name } = categories[worker.kind]
            return <li key={worker.id}><Card shadow="none" className="bg-default-100">
              <CardBody className="flex-row items-center gap-3 px-3 py-2">
                <Icon size={17} className="shrink-0 text-default-600" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-small font-medium">{name}{worker.id > 0 && ' ' + worker.id}</p>
                  <p className="truncate text-tiny text-default-600" title={worker.project}>{worker.project || '本机工作区'}</p>
                </div>
                <span className={'text-tiny ' + (worker.status === '完成后退出' ? 'text-warning-700' : 'text-default-600')}>{worker.status}</span>
              </CardBody>
            </Card></li>
          })}
        </ul>
        {queued > 0 && <p className="border-t border-divider px-4 py-2 text-tiny text-default-600">排队中 {queued} 份</p>}
      </PopoverContent>
    </Popover>
  </div>
}
