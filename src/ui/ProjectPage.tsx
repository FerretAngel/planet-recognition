/** 在同一项目中管理多份视频和截图、即时收集决定及跨素材识别证据。 */
import { Alert, Button, Card, CardBody, Chip, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Progress, Spinner } from '@heroui/react'
import { ArrowLeft, Download, HardDrive, FileImage, FileVideo, Paperclip, Pencil, Plus, Settings } from 'lucide-react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Catalog } from '../catalog'
import type { TaskProgress } from '../tasks/scheduler'
import type { ProjectObservation } from '../tasks/results'
import { EvidenceDialog } from './EvidenceDialog'
import { formatBytes } from './ProjectsPage'
import { StorageDialog } from './StorageDialog'
import { ResultBrowser } from './ResultBrowser'
import { SettingsDialog } from './SettingsDialog'
import { useRecognitionSession } from './useRecognitionSession'

/** 单个项目工作区的宿主导航接口。 */
interface PageProps {
  /** 设备当前已校验的图鉴快照。 */
  catalog: Catalog
  /** 路由对应的项目 ID。 */
  id: string
  /** 导航到另一个应用页面。 */
  navigate(path: string): void
  /** 注册当前项目无法离开的原因，传空字符串时放行。 */
  setBlock(reason: string): void
}

const phases = { initializing: '准备识别', running: '识别中', pausing: '正在暂停', paused: '已暂停',
  stopping: '正在停止', stopped: '已停止', error: '识别失败', finished: '已完成' }
const assetStatus = { queued: '排队中', running: '识别中', finished: '已完成', stopped: '已停止', error: '失败' }

/** 格式化识别耗时和源视频时长。
 * @param {number} ms 毫秒数。
 * @returns {string} 适合进度仪表的时长。
 */
function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
}

/** 独立展示时间变化的预览和进度。
 * @param {object} props 当前素材、绘图引用和队列操作。
 * @returns {JSX.Element} 预览、进度及暂停和终止动作。
 */
const LiveProgress = memo(function LiveProgress({ progress, view, stop }: {
  progress?: TaskProgress; view: ReturnType<typeof useRecognitionSession>; stop(): void
}) {
  const phase = progress?.status ?? 'initializing'
  const total = progress?.total
  const completed = progress?.completed ?? 0
  const paused = phase === 'paused' || phase === 'pausing'
  let remaining = '估算中'
  if (paused) remaining = '已暂停'
  else if (progress?.recovery) remaining = '恢复后估算'
  else if (phase !== 'initializing' && total == null) remaining = '总帧数未知'
  else if (progress?.remainingMs != null) remaining = duration(progress.remainingMs)
  return <section className="grid gap-4 rounded-large bg-default-100 p-3 sm:p-4 md:grid-cols-2" aria-label="识别进度">
    <figure className="grid min-w-0 content-start gap-1">
      <canvas ref={view.previewCanvas} aria-label="实时识别画面" className="aspect-video max-h-56 w-full rounded-medium bg-default-200 object-contain" />
      <figcaption ref={view.previewStamp} className="text-tiny tabular-nums text-default-600">等待首帧</figcaption>
    </figure>
    <div className="grid content-start gap-3">
      <div className="flex items-center justify-between gap-2"><strong>{phases[phase]}</strong>
        <span className="text-small tabular-nums">{completed}{total != null ? ' / ' + total : ''} 帧</span></div>
      <Progress size="sm" aria-label="当前素材识别进度" isIndeterminate={total == null} value={total ? completed / total * 100 : 0} />
      <dl className="grid grid-cols-2 gap-2 text-small">
        {([['预计剩余', remaining], ['已用时间', duration(progress?.elapsedMs ?? 0)],
          ['处理速度', progress?.fps == null ? '—' : progress.fps.toFixed(1) + ' 帧/秒'], ['工作线程', String(progress?.workers ?? 0)]] as const).map(([name,value]) =>
          <div key={name}><dt className="text-default-600">{name}</dt><dd className="font-medium tabular-nums">{value}</dd></div>)}
      </dl>
      {progress?.recovery && <Alert role="status" color="warning" description={progress.recovery} />}
      <div className="flex flex-wrap gap-2">
        {phase === 'paused' ? <Button size="sm" color="primary" onPress={view.resume}>继续识别</Button>
          : <Button size="sm" color="primary" isDisabled={phase !== 'running'} onPress={view.pause}>暂停识别</Button>}
        <Button size="sm" color="danger" variant="flat" isDisabled={phase === 'stopping'} onPress={stop}>停止识别</Button>
      </div>
    </div>
  </section>
})

/** 展示项目详情，素材运行期间仍可在图鉴网格中直接校对。
 * @param {PageProps} props 项目标识、目录和页面导航。
 * @returns {JSX.Element} 项目、队列、收集清单及只读证据。
 */
export function ProjectPage({ id, catalog, navigate, setBlock }: PageProps) {
  const view = useRecognitionSession({ id, catalog })
  const { project, assets, running, busy, results, overrides, pendingIds, unsavedIds } = view
  const [draftName, setDraftName] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)
  const [stopOpen, setStopOpen] = useState(false)
  const [selected, setSelected] = useState<{ name: string; observations: readonly ProjectObservation[] }>()
  const fileInput = useRef<HTMLInputElement>(null)
  const linkInput = useRef<HTMLInputElement>(null)
  const linkTarget = useRef('')
  const actions = useRef(view)
  useLayoutEffect(() => { actions.current = view }, [view])
  useLayoutEffect(() => {
    const blocking = running ? '请先停止识别，再离开当前项目。'
      : unsavedIds.size && !view.backedUpUnsaved ? '还有识别证据未保存，请重试保存或导出项目备份后再离开。'
      : busy || pendingIds.size ? '项目正在写入，请稍候再离开。' : ''
    setBlock(blocking)
    return () => setBlock('')
  }, [setBlock, running, busy, pendingIds.size, unsavedIds.size, view.backedUpUnsaved])
  const byId = useMemo(() => new Map(view.catalog.items.map(item => [item.id, item])), [view.catalog])
  const inspect = useCallback((itemId: number) => {
    const result = actions.current.results.get(itemId)
    const item = byId.get(itemId)
    if (result && item) setSelected({ name: item.name, observations: [...result.observations] })
  }, [byId])
  const collect = useCallback((itemId: number, value: boolean) => { void actions.current.setCollected(itemId, value) }, [])
  const collected = useMemo(() => {
    const ids = new Set(view.savedAutomatic)
    for (const [id, result] of results) if (result.autoCollected) ids.add(id)
    for (const [id, value] of Object.entries(overrides)) {
      if (value) ids.add(Number(id))
      else ids.delete(Number(id))
    }
    return ids
  }, [view.savedAutomatic, results, overrides])
  const active = assets.find(asset => asset.id === view.activeId)
  const queued = assets.filter(asset => asset.status === 'queued').length
  const canExport = !busy && !running && !pendingIds.size
  return <main className="workspace">
    <header className="grid min-w-0 gap-1">
      <div className="flex items-center justify-between gap-2"><Button size="sm" variant="light" className="w-fit min-w-0 justify-start gap-1 px-0 text-default-600" startContent={<ArrowLeft size={15} />}
        onPress={() => navigate('/projects')}>我的项目</Button>
        {project && <Button size="sm" variant="flat" startContent={<HardDrive size={15} />} onPress={() => setStorageOpen(true)}>空间管理</Button>}
      </div>
      {project && <><div className="page-heading min-w-0">
        <h1 className="min-w-0 break-all">{project.name}</h1>
        <Button isIconOnly variant="light" size="sm" aria-label="重命名项目" isDisabled={!!busy} onPress={() => setDraftName(project.name)}><Pencil size={15} /></Button>
      </div><p className="text-small text-default-600">创建于 {new Date(project.createdAt).toLocaleString()}</p></>}
    </header>
    {view.error && <Alert role="alert" color="danger" description={view.error} classNames={{ description: 'whitespace-pre-wrap break-words' }}
      endContent={!project && <Button size="sm" onPress={view.retryLoad}>重试</Button>} />}
    {busy && <p role="status" className="text-small text-default-600">{busy}</p>}
    {!project && !view.error && <Spinner label="读取项目" />}
    {project && <>
      <Card shadow="none" className="border border-divider"><CardBody className="gap-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><p className="text-small text-default-600">已收集</p>
            <strong className="text-3xl font-semibold tabular-nums">{collected.size}</strong>
            <span className="ml-1 text-small text-default-600">/ {view.catalog.items.length} 项</span></div>
          <div className="flex flex-wrap gap-2"><Button size="sm" variant="flat" isDisabled={!canExport}
            startContent={<Download size={14} />} onPress={() => view.writeExport(false)}>导出收集清单</Button>
            <Button size="sm" variant="flat" isDisabled={!canExport} onPress={() => view.writeExport(true)}>导出项目备份</Button></div>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-divider pt-3 text-small tabular-nums">
          <strong>项目占用 {formatBytes(project.bytes.total)}</strong>
          <span className="text-default-600">原素材 {formatBytes(project.bytes.originals)} · 证据 {formatBytes(project.bytes.evidence)} · 收集结果 {formatBytes(project.bytes.automatic + project.bytes.manual)} · 项目信息 {formatBytes(project.bytes.metadata)}</span>
        </div>
      </CardBody></Card>

      <Card shadow="none" className="border border-divider"><CardBody className="gap-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="flex items-baseline gap-2 text-lg font-semibold">
          识别素材 <span className="text-small font-normal text-default-600">{assets.length} 份</span></h2>
          <div className="flex gap-2">
            <Button size="sm" variant="flat" isIconOnly aria-label="识别设置" isDisabled={running || !!busy} onPress={() => setSettingsOpen(true)}><Settings size={16} /></Button>
            <Button size="sm" color="primary" isDisabled={!!busy} startContent={<Plus size={15} />} onPress={() => fileInput.current?.click()}>添加素材</Button>
          </div></div>
        <input ref={fileInput} type="file" multiple hidden aria-label="选择视频或截图" accept="image/*,video/*,.mp4,.mov,.webm,.mkv" onChange={event => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          if (files.length) void view.addFiles(files)
        }} />
        <input ref={linkInput} type="file" hidden aria-label="选择要关联的原素材" accept="image/*,video/*,.mp4,.mov,.webm,.mkv" onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file && linkTarget.current) void view.relink(linkTarget.current, file)
        }} />
        {!assets.length && <p className="text-small text-default-600">可一次添加多个视频或截图，也可直接在下方标记收集。</p>}
        {running && <><strong className="break-all text-small">{active?.name}</strong>
          <LiveProgress view={view} progress={view.progress} stop={() => setStopOpen(true)} /></>}
        {!!queued && !running && <Button size="sm" className="self-start" variant="flat" color="primary" isDisabled={!!busy}
          onPress={view.start}>开始队列（{queued}）</Button>}
        {!!assets.length && <ul className="grid min-w-0 divide-y divide-divider" aria-label="项目素材">
          {assets.map(asset => {
            const current = running && view.activeId === asset.id
            const interrupted = !current && asset.status === 'running'
            return <li key={asset.id} className="flex flex-wrap items-center gap-2 py-2.5">
              {asset.kind === 'image' ? <FileImage size={18} className="shrink-0 text-default-500" /> : <FileVideo size={18} className="shrink-0 text-default-500" />}
              <div className="min-w-28 flex-1"><p className="break-all text-sm font-medium">{asset.name}</p>
                <p className="text-tiny text-default-600">{asset.kind === 'image' ? '截图' : '视频 · ' + duration(asset.duration * 1000)}
                  {' · '}{formatBytes(asset.size)} · 已处理 {current ? view.progress?.completed ?? asset.frameCount : asset.frameCount} 帧</p>
                {asset.error && <p className="break-words text-tiny text-danger">{asset.error}</p>}
              </div>
              <Chip size="sm" variant="flat" color={asset.status === 'finished' ? 'success' : asset.status === 'error' ? 'danger' : current ? 'primary' : 'default'}>
                {current && view.progress ? phases[view.progress.status] : interrupted ? '上次运行未结束' : assetStatus[asset.status]}</Chip>
              {!asset.original && <Button size="sm" variant="flat" isDisabled={!!busy} startContent={<Paperclip size={14} />}
                onPress={() => { linkTarget.current = asset.id; linkInput.current?.click() }}>关联原素材</Button>}
              {unsavedIds.has(asset.id) ? <Button size="sm" variant="flat" isDisabled={!!busy} onPress={() => view.retrySave(asset.id)}>重试保存</Button>
                : !!asset.original && (interrupted || asset.status === 'stopped' || asset.status === 'error') &&
                  <Button size="sm" variant="flat" isDisabled={running || !!busy} onPress={() => view.retryAsset(asset.id)}>重新识别</Button>}
            </li>
          })}
        </ul>}
      </CardBody></Card>
      <ResultBrowser catalog={view.catalog} results={results} collected={collected} pendingIds={pendingIds} onCollect={collect} onInspect={inspect} />
    </>}
    {draftName !== null && <Modal isOpen onClose={() => setDraftName(null)} placement="auto"><ModalContent>
      <form onSubmit={async event => { event.preventDefault(); if (draftName.trim() && await view.rename(draftName.trim())) setDraftName(null) }}>
        <ModalHeader>重命名项目</ModalHeader><ModalBody><Input label="项目名称" autoFocus value={draftName} onValueChange={setDraftName} isRequired /></ModalBody>
        <ModalFooter><Button variant="flat" onPress={() => setDraftName(null)}>取消</Button><Button type="submit" color="primary" isDisabled={!!busy || !draftName.trim()}>确定</Button></ModalFooter>
      </form>
    </ModalContent></Modal>}
    {settingsOpen && <SettingsDialog initial={view.settings} onDismiss={() => setSettingsOpen(false)}
      onApply={settings => { if (view.configure(settings)) setSettingsOpen(false) }} />}
    {storageOpen && project && <StorageDialog project={project} assets={assets} blocked={!canExport || unsavedIds.size > 0} onClose={() => setStorageOpen(false)} />}
    {selected && <EvidenceDialog name={selected.name} observations={selected.observations} assets={assets} onDismiss={() => setSelected(undefined)} />}
    <Modal isOpen={stopOpen} onClose={() => setStopOpen(false)} placement="auto"><ModalContent>
      <ModalHeader>停止识别？</ModalHeader><ModalBody>当前素材已返回的证据会保留，剩余素材将等待下次启动队列。</ModalBody>
      <ModalFooter><Button variant="flat" onPress={() => setStopOpen(false)}>取消</Button>
        <Button color="danger" onPress={() => { setStopOpen(false); view.stop() }}>确认停止</Button></ModalFooter>
    </ModalContent></Modal>
  </main>
}
