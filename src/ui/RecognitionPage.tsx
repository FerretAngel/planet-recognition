/** 组织本地录屏的选择、任务控制、实时结果、人工校对及数据导出。 */
import { Alert, Button, Card, CardBody, Chip, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Progress } from '@heroui/react'
import { FileJson, FileVideo, History, Settings } from 'lucide-react'
import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import type { CatalogItem } from '../catalog'
import type { ResultCard } from '../tasks/results'
import { EvidenceDialog } from './EvidenceDialog'
import { formatBytes } from './HistoryPage'
import { ResultBrowser } from './ResultBrowser'
import { SettingsDialog } from './SettingsDialog'
import { useRecognitionSession } from './useRecognitionSession'
import type { RecognitionPageProps } from './Workspace'

const statusNames = { initializing: '初始化中', running: '识别中', pausing: '暂停中', paused: '已暂停',
  stopping: '停止中', stopped: '已停止 · 部分结果', finished: '已完成', error: '异常 · 部分结果' }
const statisticNames = { exact: '成功识别', approximate: '模糊识别', uncertain: '不确定', failed: '识别失败', lit: '最终点亮' }

/** 同一工作台用于新建识别任务和恢复已有历史，控制层只从显式用户操作启动 OCR。
 * @param {RecognitionPageProps} props 已完成初始化的词库及路由上下文。
 * @returns {JSX.Element} 移动端和宽屏共用的识别页面。
 */
export function RecognitionPage(props: RecognitionPageProps) {
  const view = useRecognitionSession(props)
  const { session, task, progress, cards, running, locked } = view
  const videoInput = useRef<HTMLInputElement>(null)
  const backupInput = useRef<HTMLInputElement>(null)
  const linkedInput = useRef<HTMLInputElement>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const [selected, setSelected] = useState<ResultCard | CatalogItem>()
  const isResult = !!task || running
  const selectedCard = selected && 'observations' in selected ? selected : undefined
  const selectedId = selected && 'id' in selected ? selected.id : selectedCard?.itemId ?? null
  const phase = task?.status ?? progress?.status
  const status = view.busy || (phase === 'finished' && !session?.summary ? '识别结束 · 尚未保存'
    : phase ? statusNames[phase] : session ? '文件就绪' : '等待文件')
  const total = progress?.total ?? (task?.status === 'finished' ? task.frames.length : null)
  const completed = progress?.completed ?? task?.frames.length ?? 0
  const counts = { exact: 0, approximate: 0, uncertain: 0, failed: 0, lit: 0 }
  for (const card of cards) {
    counts[card.status]++
    if (card.lit) counts.lit++
  }
  // 更换工作上下文或自然结束时，关闭只对上一状态有效的弹窗。
  useEffect(() => { setSelected(undefined); setSettingsOpen(false) }, [session?.meta.name, props.id])
  useEffect(() => { if (!running) setConfirmStop(false) }, [running])

  /** 读取系统文件选择，再清除控件值以允许重选同一文件。
   * @param {ChangeEvent<HTMLInputElement>} event 原生文件输入事件。
   * @param {'video'|'backup'|'relink'} kind 文件用途。
   * @returns {void} 交给任务会话执行格式校验、导入或重新关联。
   */
  function receive(event: ChangeEvent<HTMLInputElement>, kind: 'video' | 'backup' | 'relink'): void {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    view.choose(file, kind)
  }

  return <main className="workspace">
    <header className="page-heading flex-wrap justify-between">
      <h1>星布谷地图鉴助手</h1>
      <Button variant="light" startContent={<History size={18} aria-hidden />} onPress={() => props.navigate('/history')}>识别历史</Button>
    </header>
    <Card><CardBody className="gap-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">录屏识别</h2>
        <Chip variant="flat" color={phase === 'error' ? 'danger' : session?.summary ? 'success' : 'default'} role="status">{status}</Chip>
      </div>
      {session ? <div className="min-w-0">
        <p className="break-all font-semibold">{session.meta.name}</p>
        <p className="text-sm text-default-600">{session.meta.width} × {session.meta.height} · {session.meta.duration.toFixed(1)} 秒 · {formatBytes(session.meta.size)}</p>
      </div> : <p className="text-sm text-default-600">选择图鉴录屏开始识别，或导入完整备份继续校对。</p>}
      {isResult && <div className="grid gap-2">
        {(total !== null || running) && <Progress aria-label="视频帧识别进度" size="sm" value={total ? 100 * completed / total : 0}
          isIndeterminate={total === null && running} />}
        <p className="text-sm tabular-nums">已处理 {completed}{total !== null && ' / ' + total} 帧
          {total ? '（' + Math.round(100 * completed / total) + '%）' : running ? ' · 总帧数未知' : ''}
          {' · 用时 ' + Math.floor((progress?.elapsedMs ?? task?.elapsedMs ?? 0) / 1000) + ' 秒'}
          {running && ' · 运行中的 Worker ' + (progress?.workers ?? 0)}</p>
      </div>}
      <input ref={videoInput} hidden type="file" accept="video/*,.mkv,.mov,.mp4,.webm" aria-label="选择录屏文件" disabled={locked} onChange={e => receive(e, 'video')} />
      <input ref={backupInput} hidden type="file" accept=".json,application/json" aria-label="选择备份文件" disabled={locked} onChange={e => receive(e, 'backup')} />
      <input ref={linkedInput} hidden type="file" accept="video/*,.mkv,.mov,.mp4,.webm" aria-label="选择要关联的原视频" disabled={locked} onChange={e => receive(e, 'relink')} />
      <div className="flex flex-wrap items-center gap-2">
        {session && !isResult && <Button color="primary" isDisabled={locked || !!props.id} onPress={view.start}>开始识别</Button>}
        {running && !task && <>
          {phase === 'paused' ? <Button color="primary" onPress={() => view.engine.current?.resume()}>继续识别</Button>
            : <Button color="primary" isDisabled={phase !== 'running'} onPress={() => view.engine.current?.pause()}>暂停识别</Button>}
          <Button color="danger" variant="flat" isDisabled={phase === 'stopping'} onPress={() => setConfirmStop(true)}>停止识别</Button>
        </>}
        <Button className={session ? undefined : 'max-sm:w-full'} color={session ? 'default' : 'primary'} variant={session ? 'flat' : 'solid'} isDisabled={locked}
          startContent={<FileVideo size={18} aria-hidden />} onPress={() => videoInput.current?.click()}>{session ? '切换视频' : '选择视频'}</Button>
        <Button variant="flat" isDisabled={locked} startContent={<FileJson size={18} aria-hidden />} onPress={() => backupInput.current?.click()}>导入完整备份</Button>
        <Button variant="light" isDisabled={locked} startContent={<Settings size={18} aria-hidden />} onPress={() => setSettingsOpen(true)}>
          {task ? '调整结果阈值' : '识别设置'}
        </Button>
      </div>
      {session && !session.video && <Alert color="warning" description="缺少原视频，关联后可查看证据帧。"
        endContent={<Button size="sm" color="warning" variant="flat" isDisabled={locked} onPress={() => linkedInput.current?.click()}>关联原视频</Button>} />}
      {(view.error || progress?.error) && <Alert role="alert" color="danger" description={view.error || progress?.error}
        classNames={{ description: 'whitespace-pre-wrap break-words' }}
        endContent={props.id && !session && <Button size="sm" color="danger" variant="flat" onPress={view.retry}>重新加载</Button>} />}
    </CardBody></Card>
    {isResult && <>
      <section aria-label="识别结果统计" className="grid gap-3 px-1">
        <h2 className="text-lg font-semibold">结果统计</h2>
        <dl className="grid grid-cols-3 gap-x-2 gap-y-3 sm:grid-cols-5">{(Object.keys(counts) as Array<keyof typeof counts>).map(key =>
          <div key={key}><dt className="text-sm text-default-600">{statisticNames[key]}</dt>
            <dd className="text-xl font-semibold tabular-nums">{counts[key]}</dd></div>)}</dl>
      </section>
      <ResultBrowser key={task?.id ?? view.engine.current?.id} catalog={view.activeCatalog} cards={cards} onSelect={setSelected} />
      {task && <footer className="grid gap-2 pb-5">
        <p className="text-sm text-default-600" role="status">{view.dirty ? '有未保存的修改' : session?.summary ? '已保存至历史记录' : '尚未保存至历史记录'}</p>
        <div className="flex flex-wrap gap-2">
          <Button color="primary" isDisabled={locked || (!view.dirty && !!session?.summary)} onPress={view.save}>
            {session?.summary ? '保存修改' : task.status === 'finished' ? '保存至历史' : '保存部分结果'}
          </Button>
          <Button variant="flat" isDisabled={locked} onPress={() => view.writeExport(false)}>导出点亮图鉴</Button>
          <Button variant="flat" isDisabled={locked} onPress={() => view.writeExport(true)}>导出完整备份</Button>
        </div>
      </footer>}
    </>}
    {settingsOpen && <SettingsDialog initial={{ ...view.settings, ...view.thresholds }} resultsOnly={!!task}
      onDismiss={() => setSettingsOpen(false)} onApply={values => { if (view.configure(values)) setSettingsOpen(false) }} />}
    {selected && <EvidenceDialog catalog={view.activeCatalog} video={session?.video} observations={selectedCard?.observations ?? []}
      itemId={selectedId} lit={selectedCard?.lit ?? false} editable={!!task && !locked} onDismiss={() => setSelected(undefined)}
      onApply={(id, lit) => {
        const confirmsExclusion = id === null && selectedCard && !selectedCard.edited
        if (confirmsExclusion || selectedId !== id || (selectedCard?.lit ?? false) !== lit)
          view.edit(selectedCard?.sourceKeys ?? ['id:' + selectedId], id, lit)
        setSelected(undefined)
      }} />}
    <Modal isOpen={confirmStop} onClose={() => setConfirmStop(false)} placement="auto"><ModalContent>
      <ModalHeader>停止这次识别？</ModalHeader>
      <ModalBody><p>已处理的 {completed} 帧会保留，可保存部分结果。停止后，此任务无法继续。</p></ModalBody>
      <ModalFooter><Button variant="flat" onPress={() => setConfirmStop(false)}>取消</Button>
        <Button color="danger" onPress={() => { setConfirmStop(false); view.engine.current?.stop() }}>确认停止</Button></ModalFooter>
    </ModalContent></Modal>
  </main>
}
