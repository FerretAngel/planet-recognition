/** 按摘要加载本地识别历史、空间概况及任务删除入口。 */
import { Alert, Button, Card, CardBody, Chip, Divider, Progress, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Spinner } from '@heroui/react'
import { ArrowLeft, ChevronRight, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { deleteTask, listTasks, storageUsage, type TaskSummary } from '../history'

/** 将字节数格式化为使用二进制单位的容量。
 * @param {number} value 字节数。
 * @returns {string} 可读空间用量。
 */
export function formatBytes(value: number): string {
  if (value < 1024) return value + ' B'
  if (value < 1024 ** 2) return (value / 1024).toFixed(1) + ' KiB'
  if (value < 1024 ** 3) return (value / 1024 ** 2).toFixed(1) + ' MiB'
  return (value / 1024 ** 3).toFixed(2) + ' GiB'
}

/** 查看识别历史并在确认后清理单个任务的关联资源。
 * @param {{navigate: (path: string) => void}} props 站内导航回调。
 * @returns {JSX.Element} 历史列表和空间概览。
 */
export function HistoryPage({ navigate }: { navigate(path: string): void }) {
  const [items, setItems] = useState<TaskSummary[]>()
  const [space, setSpace] = useState<Awaited<ReturnType<typeof storageUsage>>>()
  const [selected, setSelected] = useState<TaskSummary>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    Promise.all([listTasks(), storageUsage()]).then(([next, usage]) => {
      if (active) { setItems(next); setSpace(usage) }
    }).catch(reason => { if (active) setError(String(reason)) })
    return () => { active = false }
  }, [reload])
  /** 删除用户已确认的任务，再重新读取汇总空间。
   * @returns {Promise<void>} 已完成清理或保留错误提示。
   */
  async function remove() {
    if (!selected) return
    setBusy(true)
    try {
      await deleteTask(selected.id)
      setSelected(undefined)
      setReload(count => count + 1)
    } catch (reason) { setError(String(reason)); setSelected(undefined) }
    finally { setBusy(false) }
  }
  return <main className="workspace">
    <header className="page-heading"><Button variant="light" isIconOnly aria-label="返回识别页" onPress={() => navigate('/recognition')}><ArrowLeft size={20} /></Button>
      <h1>识别历史</h1></header>
    {error && <Alert role="alert" color="danger" description={error}
      endContent={<Button size="sm" color="danger" variant="flat" onPress={() => setReload(v => v + 1)}>重试</Button>} />}
    {items && space ? <>
      <section aria-label="任务记录" className="grid min-w-0 gap-3">
        <h2 className="flex items-baseline gap-2 text-lg font-semibold">任务记录 <span className="text-sm font-normal text-default-600">{items.length} 个任务</span></h2>
        {items.length === 0 ? <Card shadow="sm"><CardBody className="items-start gap-3 p-5">
          <p>暂无识别任务</p><Button variant="flat" color="primary" onPress={() => navigate('/recognition')}>选择视频</Button>
        </CardBody></Card> : items.map(item => <Card key={item.id} shadow="sm"><CardBody className="flex-row items-center gap-1 p-2 sm:p-3">
          <Button variant="light" className="h-auto min-w-0 flex-1 justify-start gap-2 whitespace-normal p-2 text-left" onPress={() => navigate('/recognition/' + encodeURIComponent(item.id))}>
            <span className="grid min-w-0 flex-1 gap-1.5">
              <strong className="truncate text-base">{item.videoMeta.name}</strong>
              <span className="flex flex-wrap items-center gap-2">
                <Chip as="span" size="sm" variant="flat" color={item.status === 'finished' ? 'success' : 'warning'}>
                  {({ finished: '已完成', stopped: '已停止 · 部分结果', error: '异常 · 部分结果' })[item.status]}</Chip>
                <span className="text-sm font-medium tabular-nums">已点亮 {item.litCount} 项</span>
              </span>
              <span className="text-xs leading-relaxed text-default-600">
                {new Date(item.createdAt).toLocaleString()} · {item.frameCount} 帧 · 耗时 {Math.round(item.elapsedMs / 1000)} 秒 · {formatBytes(item.bytes.total)}
              </span>
            </span><ChevronRight size={18} aria-hidden className="shrink-0 text-default-500" />
          </Button>
          <Button color="danger" variant="light" isIconOnly aria-label={'删除 ' + item.videoMeta.name} onPress={() => setSelected(item)}><Trash2 size={17} /></Button>
        </CardBody></Card>)}
      </section>
      <Card shadow="sm"><CardBody className="gap-4 p-5">
        <h2 className="text-lg font-semibold">本地存储</h2>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          {([['历史任务', items.reduce((sum, item) => sum + item.bytes.total, 0)], ['共享模型', space.models], ['图鉴数据', space.catalogs]] as const)
            .map(([name, bytes]) => <div key={name}><dt className="text-sm text-default-600">{name}</dt><dd className="mt-1 font-semibold tabular-nums">{formatBytes(bytes)}</dd></div>)}
        </dl>
        {space.quota != null && space.quota > 0 && space.usage != null && <>
          <Divider /><Progress aria-label="浏览器估算占用" size="sm" value={Math.min(100, space.usage / space.quota * 100)}
            label="浏览器估算占用" showValueLabel valueLabel={formatBytes(space.usage) + ' / ' + formatBytes(space.quota)}
            classNames={{ label: 'text-small text-default-600', value: 'text-small tabular-nums' }} />
        </>}
      </CardBody></Card>
    </> : !error && <Spinner label="读取历史记录" />}
    <Modal isOpen={!!selected} onClose={() => { if (!busy) setSelected(undefined) }} placement="auto" isDismissable={!busy} isKeyboardDismissDisabled={busy}><ModalContent>
      <ModalHeader>删除这次识别？</ModalHeader><ModalBody><p>将删除「{selected?.videoMeta.name}」的本地视频、识别证据和人工修改。</p></ModalBody>
      <ModalFooter><Button variant="flat" isDisabled={busy} onPress={() => setSelected(undefined)}>取消</Button><Button color="danger" isLoading={busy} onPress={remove}>删除任务</Button></ModalFooter>
    </ModalContent></Modal>
  </main>
}
