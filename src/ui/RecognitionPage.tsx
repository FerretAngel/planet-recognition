/** 面向录屏识别、运行进度及证据校对的单页工作区。 */
import { Alert, Button, Card, CardBody, Chip, Divider, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Progress } from '@heroui/react'
import { FileJson, FileVideo, History, Pause, Play, Settings, Square } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import type { ResultCard } from '../tasks/results'
import { EvidenceDialog } from './EvidenceDialog'
import { formatBytes } from './HistoryPage'
import { ResultBrowser, resultLabels } from './ResultBrowser'
import { SettingsDialog } from './SettingsDialog'
import { useRecognitionSession } from './useRecognitionSession'
import type { RecognitionPageProps } from './Workspace'

const statusNames = { initializing: '初始化中', running: '识别中', pausing: '暂停中', paused: '已暂停',
  stopping: '停止中', stopped: '已停止 · 部分结果', finished: '已完成', error: '异常 · 部分结果' }

/** 将经过时间和剩余时间格式化为自然中文单位。
 * @param {number} ms 毫秒数。
 * @returns {string} 精确到秒的时长。
 */
function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return seconds + ' 秒'
  const minutes = Math.floor(seconds / 60)
  return (minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' : '') + minutes % 60 + ' 分 ' + seconds % 60 + ' 秒'
}

/** 展示待选择文件、运行、终止及历史任务并共享识别证据入口。
 * @param {RecognitionPageProps} props 初始化后的目录和路由接口。
 * @returns {JSX.Element} 任务控制、进度、结果筛选和详情。
 */
export function RecognitionPage(props: RecognitionPageProps) {
  const view = useRecognitionSession(props)
  const { session, task, progress, cards, running, locked } = view
  const videoInput = useRef<HTMLInputElement>(null)
  const backupInput = useRef<HTMLInputElement>(null)
  const linkedInput = useRef<HTMLInputElement>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const [selected, setSelected] = useState<ResultCard>()
  const taskKey = task?.id ?? view.engine.current?.id
  const phase = task?.status ?? progress?.status
  const live = running && !task
  const hasResults = !!task || live
  const status = view.busy || (phase === 'finished' && !session?.summary ? '识别结束 · 尚未保存'
    : phase ? statusNames[phase] : session ? '文件就绪' : '等待文件')
  const total = progress?.total ?? (task?.status === 'finished' ? task.frames.length : null)
  const completed = progress?.completed ?? task?.frames.length ?? 0
  const percent = total ? 100 * completed / total : null
  let remaining = '估算中'
  if (phase === 'paused' || phase === 'pausing') remaining = statusNames[phase]
  else if (progress?.recovery) remaining = '恢复后估算'
  else if (phase !== 'initializing' && total === null) remaining = '总帧数未知'
  else if (progress?.remainingMs != null) remaining = duration(Math.ceil(progress.remainingMs / 1000) * 1000)
  const counts = useMemo(() => {
    const values = { lit: 0, exact: 0, approximate: 0, uncertain: 0, failed: 0 }
    for (const card of cards) {
      values[card.status]++
      if (card.lit) values.lit++
    }
    return values
  }, [cards])
  // 入库替换地址时同一个任务继续使用已打开的证据，只有实际任务更换才释放。
  useEffect(() => { setSelected(undefined); setSettingsOpen(false) }, [taskKey])
  useEffect(() => { if (!live) setConfirmStop(false) }, [live])

  /** 转交用户选择的本地文件，允许多次选择同一文件。
   * @param {ChangeEvent<HTMLInputElement>} event 系统文件输入事件。
   * @param {'video'|'backup'|'relink'} kind 新录屏、完整备份或关联原片。
   * @returns {void} 会话负责后续校验和加载。
   */
  function receive(event: ChangeEvent<HTMLInputElement>, kind: 'video' | 'backup' | 'relink'): void {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    view.choose(file, kind)
  }

  const needsSave = view.dirty || !session?.summary
  const saveButton = <Button size="sm" color={needsSave ? 'primary' : 'default'} variant={needsSave ? 'solid' : 'light'}
    isDisabled={locked || !needsSave} onPress={view.save}>
    {session?.summary ? '保存修改' : task?.status === 'finished' ? '保存至历史' : '保存部分结果'}
  </Button>
  const litExportButton = <Button size="sm" color={needsSave ? 'default' : 'primary'} variant={needsSave ? 'flat' : 'solid'}
    isDisabled={locked} onPress={() => view.writeExport(false)}>导出点亮图鉴</Button>
  const resultSummary = <Card><CardBody className="gap-3 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">结果统计</h2>
      {task && <Chip color={task.status === 'error' ? 'danger' : task.status === 'stopped' ? 'warning' : session?.summary ? 'success' : 'default'}
        variant="flat" role="status">{status}</Chip>}
    </div>
    <div className="flex flex-wrap items-baseline gap-x-2">
      <span className="font-medium">最终点亮</span><strong className="text-3xl font-semibold tabular-nums">{counts.lit}</strong>
      <span className="ml-auto text-small text-default-600">已返回 {cards.length} 项</span>
    </div>
    <dl className="grid grid-cols-4 gap-1">{(Object.keys(resultLabels) as Array<keyof typeof resultLabels>).map(key =>
      <div key={key}><dt className="text-tiny text-default-600 sm:text-small">{resultLabels[key]}</dt>
        <dd className="font-medium tabular-nums">{counts[key]}</dd></div>)}</dl>
    {task && <><Divider /><div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-small text-default-600" role="status">{view.dirty ? '有未保存的修改' : session?.summary ? '已保存至历史记录' : '尚未保存至历史记录'}</p>
      <div className="flex flex-wrap gap-2">
        {needsSave && saveButton}{litExportButton}
        <Button size="sm" variant="flat" isDisabled={locked} onPress={() => view.writeExport(true)}>导出完整备份</Button>
        {!needsSave && saveButton}
      </div>
    </div></>}
    {live && view.dirty && <p role="status" className="text-small text-default-600">有未保存的修改</p>}
  </CardBody></Card>

  return <main className="workspace">
    <header className="page-heading flex-wrap justify-between">
      <h1>星布谷地图鉴助手</h1>
      <Button variant="light" className="min-w-0 gap-1 px-1 sm:gap-2 sm:px-3" startContent={<History size={18} aria-hidden />}
        onPress={() => props.navigate('/history')}>识别历史</Button>
    </header>
    <input ref={videoInput} hidden type="file" accept="video/*,.mkv,.mov,.mp4,.webm" aria-label="选择录屏文件" disabled={locked} onChange={e => receive(e, 'video')} />
    <input ref={backupInput} hidden type="file" accept=".json,application/json" aria-label="选择备份文件" disabled={locked} onChange={e => receive(e, 'backup')} />
    <input ref={linkedInput} hidden type="file" accept="video/*,.mkv,.mov,.mp4,.webm" aria-label="选择要关联的原视频" disabled={locked} onChange={e => receive(e, 'relink')} />

    {task && resultSummary}
    <Card><CardBody className="gap-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-semibold">{task ? '录屏信息' : '录屏识别'}</h2>
        {!task && <Chip variant="flat" color={phase === 'error' ? 'danger' : phase === 'stopped' || phase === 'paused' ? 'warning'
          : live ? 'primary' : 'default'} role="status">{status}</Chip>}
      </div>
      {session ? <div className="min-w-0">
        <p className="break-all font-semibold">{session.meta.name}</p>
        <p className="text-small text-default-600">{session.meta.width} × {session.meta.height} · {session.meta.duration.toFixed(1)} 秒 · {formatBytes(session.meta.size)}</p>
      </div> : <p className="text-small text-default-600">选择图鉴录屏开始识别，或导入完整备份继续校对。</p>}

      {live && session && <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] md:items-center">
        <figure className="grid min-w-0 gap-2">
          <div className="grid max-h-72 place-items-center overflow-hidden rounded-large bg-default-100"
            style={{ aspectRatio: session.meta.width + ' / ' + session.meta.height }}>
            <canvas ref={view.previewCanvas} aria-label="实时识别画面" className="block max-h-72 w-full object-contain" />
          </div>
          <figcaption className="flex flex-wrap justify-between gap-1 text-tiny text-default-600">
            <span>实时预览</span><span ref={view.previewStamp} className="tabular-nums">等待首帧</span>
          </figcaption>
        </figure>
        <section className="grid gap-3" aria-label="识别进度">
          <div className="flex justify-between gap-2 text-small tabular-nums">
            <strong>已处理 {completed}{total !== null && ' / ' + total} 帧</strong><span>{percent === null ? '总帧数未知' : Math.round(percent) + '%'}</span>
          </div>
          <Progress aria-label="视频帧识别进度" size="sm" isIndeterminate={percent === null} value={percent ?? 0} />
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-small">
            <div><dt className="text-default-600">已用时间</dt><dd className="tabular-nums">{duration(progress?.elapsedMs ?? 0)}</dd></div>
            <div><dt className="text-default-600">预计剩余</dt><dd className="tabular-nums">{remaining}</dd></div>
            <div><dt className="text-default-600">处理速度</dt><dd className="tabular-nums">{progress?.fps == null ? '—' : progress.fps.toFixed(1) + ' 帧/秒'}</dd></div>
            <div><dt className="text-default-600">运行中的 Worker</dt><dd className="tabular-nums">{progress?.workers ?? 0} / {view.settings.workers}</dd></div>
          </dl>
        </section>
      </div>}
      {progress?.recovery && live && <Alert color="warning" role="status" description={progress.recovery} />}
      {task && <p className="text-small tabular-nums text-default-600">已处理 {completed} 帧 · 用时 {duration(task.elapsedMs)}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {session && !hasResults && <Button color="primary" startContent={<Play size={16} aria-hidden />} isDisabled={locked || !!props.id} onPress={view.start}>开始识别</Button>}
        {live ? <>
          {phase === 'paused' ? <Button color="primary" startContent={<Play size={16} aria-hidden />} onPress={() => view.engine.current?.resume()}>继续识别</Button>
            : <Button color="primary" startContent={<Pause size={16} aria-hidden />} isDisabled={phase !== 'running'} onPress={() => view.engine.current?.pause()}>暂停识别</Button>}
          <Button color="danger" variant="flat" startContent={<Square size={15} aria-hidden />} isDisabled={phase === 'stopping'} onPress={() => setConfirmStop(true)}>停止识别</Button>
        </> : <>
          <Button className={session ? undefined : 'max-sm:w-full'} color={session ? 'default' : 'primary'} variant={session ? 'flat' : 'solid'} isDisabled={locked}
            startContent={<FileVideo size={18} aria-hidden />} onPress={() => videoInput.current?.click()}>{session ? '切换视频' : '选择视频'}</Button>
          <Button variant="flat" isDisabled={locked} startContent={<FileJson size={18} aria-hidden />} onPress={() => backupInput.current?.click()}>导入完整备份</Button>
          <Button variant="light" isDisabled={locked} startContent={<Settings size={18} aria-hidden />} onPress={() => setSettingsOpen(true)}>
            {task ? '调整结果阈值' : '识别设置'}
          </Button>
        </>}
      </div>
      {session && !session.video && <Alert color="warning" description="缺少原视频，关联后可查看证据帧。"
        endContent={<Button size="sm" color="warning" variant="flat" isDisabled={locked} onPress={() => linkedInput.current?.click()}>关联原视频</Button>} />}
      {(view.error || progress?.error) && <Alert role="alert" color="danger" description={view.error || progress?.error}
        classNames={{ description: 'whitespace-pre-wrap break-words' }}
        endContent={props.id && !session && <Button size="sm" color="danger" variant="flat" onPress={view.retry}>重新加载</Button>} />}
    </CardBody></Card>

    {hasResults && <>
      {!task && resultSummary}
      <ResultBrowser key={taskKey} catalog={view.activeCatalog} cards={cards} detailOpen={!!selected} onSelect={card =>
        setSelected({ ...card, sourceKeys: [...card.sourceKeys] })} />
    </>}

    {settingsOpen && <SettingsDialog initial={{ ...view.settings, ...view.thresholds }} resultsOnly={!!task}
      onDismiss={() => setSettingsOpen(false)} onApply={values => { if (view.configure(values)) setSettingsOpen(false) }} />}
    {selected && <EvidenceDialog catalog={view.activeCatalog} video={session?.video} observations={selected.observations}
      itemId={selected.itemId} lit={selected.lit} editable={view.canEdit} onDismiss={() => setSelected(undefined)}
      onApply={(id, lit) => {
        view.edit(selected.sourceKeys, id, lit)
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
