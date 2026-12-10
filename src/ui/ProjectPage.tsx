/** 在同一项目中管理多份视频和截图、即时收集决定及跨素材识别证据。 */
import {
  Alert,
  Button,
  type ButtonProps,
  Card,
  CardBody,
  Chip,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Progress,
  Spinner,
  Tooltip,
} from '@heroui/react'
import {
  ArrowLeft,
  Download,
  FileImage,
  FileVideo,
  HardDrive,
  type LucideIcon,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Save,
  Settings,
  Square,
  Upload,
} from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Catalog } from '../catalog'
import { canControl } from '../projects/types'
import { buildReport, type CollectionReport } from '../reports/collection'
import type { ProjectObservation } from '../tasks/results'
import { CollectionReportDialog } from './CollectionReportDialog'
import { EvidenceDialog } from './EvidenceDialog'
import { ProjectProfileDialog } from './ProjectProfileDialog'
import { formatBytes } from './ProjectsPage'
import { ResultBrowser } from './ResultBrowser'
import { SettingsDialog } from './SettingsDialog'
import { StorageDialog } from './StorageDialog'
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

const phases = {
  initializing: '准备识别',
  running: '识别中',
  pausing: '正在暂停',
  paused: '已暂停',
  stopping: '正在停止',
  stopped: '已停止',
  error: '识别失败',
  finished: '已完成',
}
const assetStatus = {
  ready: '准备就绪',
  queued: '排队中',
  running: '识别中',
  paused: '已暂停',
  finished: '已完成',
  stopped: '已停止',
  error: '失败',
}

/** 素材行中的图标操作，名称同时用于悬停提示和读屏。
 * @param {object} props 操作名称、图标和 HeroUI 按钮属性。
 * @returns {JSX.Element} 可通过键盘或指针操作的图标按钮。
 */
function AssetAction({
  label,
  icon: Icon,
  ...props
}: Pick<ButtonProps, 'color' | 'isDisabled' | 'onPress'> & { label: string; icon: LucideIcon }) {
  return (
    <Tooltip content={label}>
      <Button {...props} size="sm" variant="flat" isIconOnly aria-label={label}>
        <Icon size={16} aria-hidden />
      </Button>
    </Tooltip>
  )
}

/** 格式化识别耗时和源视频时长。
 * @param {number} ms 毫秒数。
 * @returns {string} 适合进度仪表的时长。
 */
function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒'
}

/** 展示项目详情，素材运行期间仍可在图鉴网格中直接校对。
 * @param {PageProps} props 项目标识、目录和页面导航。
 * @returns {JSX.Element} 项目、队列、收集清单及只读证据。
 */
export function ProjectPage({ id, catalog, navigate, setBlock }: PageProps) {
  const view = useRecognitionSession({ id, catalog })
  const { project, assets, running, busy, results, overrides, pendingIds, unsavedIds } = view
  const [editingProfile, setEditingProfile] = useState(false)
  const [report, setReport] = useState<CollectionReport>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)
  const [stopTarget, setStopTarget] = useState<{ ids: string[]; name?: string }>()
  const [selected, setSelected] = useState<{ name: string; observations: readonly ProjectObservation[] }>()
  const journalInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const linkInput = useRef<HTMLInputElement>(null)
  const linkTarget = useRef('')
  const actions = useRef(view)
  useLayoutEffect(() => {
    actions.current = view
  }, [view])
  useLayoutEffect(() => {
    const blocking = unsavedIds.size
      ? '还有识别证据未保存，请先重试保存。'
      : busy || pendingIds.size
        ? '项目正在写入，请稍候再离开。'
        : ''
    setBlock(blocking)
    return () => setBlock('')
  }, [setBlock, busy, pendingIds.size, unsavedIds.size])
  const byId = useMemo(() => new Map(view.catalog.items.map((item) => [item.id, item])), [view.catalog])
  const inspect = useCallback(
    (itemId: number) => {
      const result = actions.current.results.get(itemId)
      const item = byId.get(itemId)
      if (result && item) setSelected({ name: item.name, observations: [...result.observations] })
    },
    [byId],
  )
  const collect = useCallback((itemId: number, value: boolean) => {
    void actions.current.setCollected(itemId, value)
  }, [])
  const collected = useMemo(() => {
    const ids = new Set(view.savedAutomatic)
    for (const [id, result] of results) if (result.autoCollected) ids.add(id)
    for (const [id, value] of Object.entries(overrides)) {
      if (value) ids.add(Number(id))
      else ids.delete(Number(id))
    }
    return ids
  }, [view.savedAutomatic, results, overrides])
  const startIds = assets
    .filter((asset) => asset.original && !unsavedIds.has(asset.id) && canControl(asset, 'start'))
    .map((asset) => asset.id)
  const pauseIds = assets.filter((asset) => canControl(asset, 'pause')).map((asset) => asset.id)
  const stopIds = assets.filter((asset) => canControl(asset, 'stop')).map((asset) => asset.id)
  const canTransfer = !busy && !running && !pendingIds.size && !unsavedIds.size
  return (
    <main className="workspace">
      <header className="grid min-w-0 gap-1">
        <div className="flex items-center justify-between gap-2">
          <Button
            size="sm"
            variant="flat"
            startContent={<ArrowLeft size={15} />}
            onPress={() => navigate('/projects')}
          >
            我的项目
          </Button>
          {project && (
            <Button
              size="sm"
              variant="flat"
              startContent={<HardDrive size={15} />}
              onPress={() => setStorageOpen(true)}
            >
              空间管理
            </Button>
          )}
        </div>
        {project && (
          <>
            <div className="page-heading min-w-0">
              <h1 className="min-w-0 break-all">{project.name}</h1>
              <Button
                isIconOnly
                variant="light"
                size="sm"
                aria-label="编辑项目资料"
                isDisabled={!!busy}
                onPress={() => setEditingProfile(true)}
              >
                <Pencil size={15} />
              </Button>
            </div>
            <p className="text-small text-default-600">
              创建于 {new Date(project.createdAt).toLocaleString()}
            </p>
          </>
        )}
      </header>
      {view.error && (
        <Alert
          role="alert"
          color="danger"
          description={view.error}
          classNames={{ description: 'whitespace-pre-wrap break-words' }}
          endContent={
            !project && (
              <Button size="sm" onPress={view.retryLoad}>
                重试
              </Button>
            )
          }
        />
      )}
      {busy && (
        <p role="status" className="text-small text-default-600">
          {busy}
        </p>
      )}
      {!project && !view.error && <Spinner label="读取项目" />}
      {project && (
        <>
          <Card shadow="none" className="border border-divider">
            <CardBody className="gap-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-small text-default-600">已收集</p>
                  <strong className="text-3xl font-semibold tabular-nums">{collected.size}</strong>
                  <span className="ml-1 text-small text-default-600">/ {view.catalog.items.length} 项</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <input
                    hidden
                    ref={journalInput}
                    type="file"
                    accept=".json,application/json"
                    aria-label="选择 Wiki 手账文件"
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      event.target.value = ''
                      if (file) void view.previewImport(file)
                    }}
                  />
                  <Button
                    size="sm"
                    variant="flat"
                    isDisabled={!canTransfer}
                    startContent={<Upload size={14} />}
                    onPress={() => journalInput.current?.click()}
                  >
                    导入数据
                  </Button>
                  <Button
                    size="sm"
                    variant="flat"
                    isDisabled={!canTransfer}
                    startContent={<Download size={14} />}
                    onPress={view.writeExport}
                  >
                    导出数据
                  </Button>
                  <Button
                    size="sm"
                    variant="flat"
                    startContent={<FileImage size={14} />}
                    isDisabled={!canTransfer}
                    onPress={() => setReport(buildReport(project, view.catalog, collected))}
                  >
                    导出统计图片
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-divider pt-3 text-small tabular-nums">
                <strong>项目占用 {formatBytes(project.bytes.total)}</strong>
                <span className="text-default-600">
                  原素材 {formatBytes(project.bytes.originals)} · 证据 {formatBytes(project.bytes.evidence)} ·
                  收集结果 {formatBytes(project.bytes.automatic + project.bytes.manual)} · 项目信息{' '}
                  {formatBytes(project.bytes.metadata)}
                </span>
              </div>
            </CardBody>
          </Card>

          <Card shadow="none" className="border border-divider">
            <CardBody className="gap-3 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-baseline gap-2 text-lg font-semibold">
                  识别素材 <span className="text-small font-normal text-default-600">{assets.length} 份</span>
                </h2>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="flat"
                    isIconOnly
                    aria-label="识别设置"
                    isDisabled={!!busy}
                    onPress={() => setSettingsOpen(true)}
                  >
                    <Settings size={16} />
                  </Button>
                  <Button
                    size="sm"
                    color="primary"
                    isDisabled={!!busy}
                    startContent={<Plus size={15} />}
                    onPress={() => fileInput.current?.click()}
                  >
                    添加素材
                  </Button>
                </div>
              </div>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                aria-label="选择视频或截图"
                accept="image/*,video/*,.mp4,.mov,.webm,.mkv"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? [])
                  event.target.value = ''
                  if (files.length) void view.addFiles(files)
                }}
              />
              <input
                ref={linkInput}
                type="file"
                hidden
                aria-label="选择要关联的原素材"
                accept="image/*,video/*,.mp4,.mov,.webm,.mkv"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file && linkTarget.current) void view.relink(linkTarget.current, file)
                }}
              />
              {!assets.length && (
                <p className="text-small text-default-600">
                  可一次添加多个视频或截图，也可直接在下方标记收集。
                </p>
              )}
              {!!assets.length && (
                <fieldset aria-label="项目任务操作" className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="flat"
                    color="primary"
                    startContent={<Play size={14} />}
                    isDisabled={!!busy || !startIds.length}
                    onPress={() => view.control('start', startIds)}
                  >
                    全部开始
                  </Button>
                  <Button
                    size="sm"
                    variant="flat"
                    startContent={<Pause size={14} />}
                    isDisabled={!!busy || !pauseIds.length}
                    onPress={() => view.control('pause', pauseIds)}
                  >
                    全部暂停
                  </Button>
                  <Button
                    size="sm"
                    variant="flat"
                    color="danger"
                    startContent={<Square size={14} />}
                    isDisabled={!!busy || !stopIds.length}
                    onPress={() => setStopTarget({ ids: stopIds })}
                  >
                    全部停止
                  </Button>
                </fieldset>
              )}
              {!!assets.length && (
                <ul className="grid min-w-0 divide-y divide-divider" aria-label="项目素材">
                  {assets.map((asset) => {
                    const current = running && view.activeId === asset.id
                    const progress = current ? view.progress : undefined
                    const total = progress?.total
                    const FileIcon = asset.kind === 'image' ? FileImage : FileVideo
                    return (
                      <li
                        key={asset.id}
                        className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 py-3"
                      >
                        <FileIcon
                          size={18}
                          className="text-default-500"
                          aria-label={asset.kind === 'image' ? '截图' : '视频'}
                          role="img"
                        />
                        <div className="min-w-0">
                          <p title={asset.name} className="truncate text-sm font-medium">
                            {asset.name}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-tiny tabular-nums text-default-600">
                            <Chip
                              size="sm"
                              variant="flat"
                              color={
                                asset.status === 'finished'
                                  ? 'success'
                                  : asset.status === 'error'
                                    ? 'danger'
                                    : current
                                      ? 'primary'
                                      : 'default'
                              }
                            >
                              {progress?.recovery
                                ? '恢复中'
                                : progress
                                  ? phases[progress.status]
                                  : assetStatus[asset.status]}
                            </Chip>
                            {asset.kind === 'video' && (
                              <span>视频时长 {duration(asset.duration * 1000)}</span>
                            )}
                            <span>{formatBytes(asset.size)}</span>
                            <span>
                              已处理 {progress?.completed ?? asset.frameCount}
                              {total != null && ' / ' + total} 帧
                            </span>
                            {progress &&
                              total != null &&
                              ['initializing', 'running'].includes(progress.status) && (
                                <span>
                                  {progress.completed === total
                                    ? '正在收尾…'
                                    : progress.remainingMs === undefined
                                      ? '正在估算剩余时间…'
                                      : '预计剩余 ' + duration(Math.max(1000, progress.remainingMs))}
                                </span>
                              )}
                          </div>
                          {current && (
                            <Progress
                              size="sm"
                              className="mt-1.5"
                              aria-label="当前素材识别进度"
                              isIndeterminate={total == null}
                              value={total ? ((progress?.completed ?? 0) / total) * 100 : 0}
                            />
                          )}
                        </div>
                        <div className="flex items-center gap-1">
                          {asset.original && !unsavedIds.has(asset.id) && canControl(asset, 'start') && (
                            <AssetAction
                              label={asset.status === 'paused' ? '继续' : '开始'}
                              icon={Play}
                              color="primary"
                              isDisabled={!!busy || current}
                              onPress={() => view.control('start', [asset.id])}
                            />
                          )}
                          {canControl(asset, 'pause') && (
                            <AssetAction
                              label="暂停识别"
                              icon={Pause}
                              isDisabled={!!busy}
                              onPress={() => view.control('pause', [asset.id])}
                            />
                          )}
                          {canControl(asset, 'stop') && (
                            <AssetAction
                              label="停止识别"
                              icon={Square}
                              color="danger"
                              isDisabled={!!busy}
                              onPress={() => setStopTarget({ ids: [asset.id], name: asset.name })}
                            />
                          )}
                          {!asset.original && (
                            <AssetAction
                              label="关联原素材"
                              icon={Paperclip}
                              isDisabled={!!busy}
                              onPress={() => {
                                linkTarget.current = asset.id
                                linkInput.current?.click()
                              }}
                            />
                          )}
                          {unsavedIds.has(asset.id) ? (
                            <AssetAction
                              label="重试保存"
                              icon={Save}
                              isDisabled={!!busy}
                              onPress={() => view.retrySave(asset.id)}
                            />
                          ) : (
                            !!asset.original &&
                            (asset.status === 'stopped' ||
                              asset.status === 'error' ||
                              (asset.status === 'paused' && asset.evidenceCleared)) && (
                              <AssetAction
                                label="重新识别"
                                icon={RotateCcw}
                                isDisabled={current || !!busy}
                                onPress={() => view.retryAsset(asset.id)}
                              />
                            )
                          )}
                        </div>
                        {asset.error && (
                          <p className="col-start-2 col-end-4 break-words text-tiny text-danger">
                            {asset.error}
                          </p>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </CardBody>
          </Card>
          <ResultBrowser
            catalog={view.catalog}
            results={results}
            collected={collected}
            pendingIds={pendingIds}
            onCollect={collect}
            onInspect={inspect}
          />
        </>
      )}
      {view.importPreview && (
        <Modal isOpen onClose={view.cancelImport} placement="auto">
          <ModalContent>
            <ModalHeader>导入 Wiki 手账</ModalHeader>
            <ModalBody>
              <p className="break-words">
                将「{view.importPreview.file.name}」应用到项目「{project?.name}」。
              </p>
              <p>
                收集进度将新增 {view.importPreview.added} 项，移除 {view.importPreview.removed} 项，导入后共{' '}
                {view.importPreview.total} 项。
              </p>
              <p className="text-small text-default-600">
                格式 v{view.importPreview.version} · 文件数据版本 {view.importPreview.dataVersion ?? '未记录'}{' '}
                · 项目数据版本 {view.catalog.dataVersion ?? '未记录'}
              </p>
              <p className="text-small text-default-600">
                文件中的心愿单、材料清单、生物星级及其他专题记录也将替换项目内的手账数据。
              </p>
            </ModalBody>
            <ModalFooter>
              <Button variant="flat" onPress={view.cancelImport}>
                取消
              </Button>
              <Button color="primary" isDisabled={!canTransfer} onPress={view.applyImport}>
                确认导入
              </Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
      )}
      {editingProfile && project && (
        <ProjectProfileDialog
          initial={project}
          busy={!!busy}
          error={view.error}
          onSave={view.saveProfile}
          onClose={() => setEditingProfile(false)}
        />
      )}
      {report && <CollectionReportDialog data={report} onClose={() => setReport(undefined)} />}
      {settingsOpen && (
        <SettingsDialog
          initial={view.settings}
          onDismiss={() => setSettingsOpen(false)}
          onApply={(settings) => {
            if (view.configure(settings)) setSettingsOpen(false)
          }}
        />
      )}
      {storageOpen && project && (
        <StorageDialog
          project={project}
          assets={assets}
          blocked={!canTransfer}
          onClose={() => setStorageOpen(false)}
        />
      )}
      {selected && (
        <EvidenceDialog
          name={selected.name}
          observations={selected.observations}
          assets={assets}
          onDismiss={() => setSelected(undefined)}
        />
      )}
      <Modal isOpen={!!stopTarget} onClose={() => setStopTarget(undefined)} placement="auto">
        <ModalContent>
          <ModalHeader>{stopTarget?.name ? '停止这份素材的识别？' : '停止所选任务？'}</ModalHeader>
          <ModalBody>
            <p className="break-words">
              {stopTarget?.name
                ? '素材：' + stopTarget.name
                : '将停止本项目的 ' + (stopTarget?.ids.length ?? 0) + ' 个任务。'}
            </p>
            <p>已返回的识别证据和收集结果会保留。</p>
          </ModalBody>
          <ModalFooter>
            <Button variant="flat" onPress={() => setStopTarget(undefined)}>
              取消
            </Button>
            <Button
              color="danger"
              onPress={() => {
                if (stopTarget) void view.control('stop', stopTarget.ids)
                setStopTarget(undefined)
              }}
            >
              确认停止
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </main>
  )
}
