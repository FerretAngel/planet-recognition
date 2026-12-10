/** 本地项目列表、创建和按项目统计的存储空间。 */
import {
  Alert,
  Button,
  Card,
  CardBody,
  Divider,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Progress,
  Spinner,
} from '@heroui/react'
import { ChevronRight, Folder, FolderOpen, Info, Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Catalog } from '../catalog'
import { createProject, deleteProject, listProjects, type ProjectSummary, storageUsage } from '../projects'
import { background } from '../tasks/background'
import { useRelease } from './ReleaseManager'

/** 将容量转换为可读的二进制单位。
 * @param {number} value 字节数。
 * @returns {string} 含单位的大小。
 */
export function formatBytes(value: number): string {
  if (value < 1024) return value + ' B'
  if (value < 1024 ** 2) return (value / 1024).toFixed(1) + ' KiB'
  if (value < 1024 ** 3) return (value / 1024 ** 2).toFixed(1) + ' MiB'
  return (value / 1024 ** 3).toFixed(2) + ' GiB'
}

/** 浏览本机项目并进入独立工作区。
 * @param {{catalog:Catalog,navigate:Function}} props 创建项目使用的图鉴及导航回调。
 * @returns {JSX.Element} 项目列表和本地空间统计。
 */
export function ProjectsPage({ catalog, navigate }: { catalog: Catalog; navigate(path: string): void }) {
  const { openAbout } = useRelease()
  const [items, setItems] = useState<ProjectSummary[]>()
  const [space, setSpace] = useState<Awaited<ReturnType<typeof storageUsage>>>()
  const [selected, setSelected] = useState<ProjectSummary>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [reload, setReload] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 刷新计数变化时需要重新读取项目和存储用量。
  useEffect(() => {
    let active = true
    setError('')
    Promise.all([listProjects(), storageUsage()])
      .then(([list, usage]) => {
        if (active) {
          setItems(list)
          setSpace(usage)
        }
      })
      .catch((reason) => {
        if (active) setError(String(reason))
      })
    return () => {
      active = false
    }
  }, [reload])

  useEffect(() => {
    const unsubscribe = background.onSummary((summary) =>
      setItems((current) =>
        current?.map((item) => (item.id === summary.id && item.revision < summary.revision ? summary : item)),
      ),
    )
    const refresh = () => {
      if (!document.hidden) setReload((value) => value + 1)
    }
    document.addEventListener('visibilitychange', refresh)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])

  /** 从当前图鉴创建项目，待事务完成后打开。
   * @returns {Promise<void>} 失败时保留列表并显示原因。
   */
  async function openNew() {
    if (busy) return
    setBusy('正在创建项目')
    setError('')
    try {
      const project = await createProject(catalog)
      navigate('/projects/' + encodeURIComponent(project.id))
    } catch (reason) {
      setError(String(reason))
    } finally {
      setBusy('')
    }
  }
  /** 删除确认的整个项目并刷新空间统计。
   * @returns {Promise<void>} 已提交删除或显示故障原因。
   */
  async function remove() {
    if (!selected || busy) return
    setBusy('正在删除项目')
    try {
      await deleteProject(selected.id)
      setSelected(undefined)
      setReload((x) => x + 1)
    } catch (reason) {
      setSelected(undefined)
      setError(String(reason))
    } finally {
      setBusy('')
    }
  }
  const total = items?.reduce((sum, project) => sum + project.bytes.total, 0) ?? 0
  return (
    <main className="workspace">
      <header className="page-heading flex-wrap justify-between">
        <h1>我的项目</h1>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="flat"
            startContent={<Info size={16} aria-hidden />}
            isDisabled={!!busy}
            onPress={openAbout}
          >
            关于
          </Button>
          <Button
            color="primary"
            isDisabled={!!busy}
            startContent={<Plus size={17} />}
            onPress={() => openNew()}
          >
            新建项目
          </Button>
        </div>
      </header>
      {busy && (
        <p role="status" className="text-small text-default-600">
          {busy}
        </p>
      )}
      {error && (
        <Alert
          role="alert"
          color="danger"
          description={error}
          endContent={
            <Button size="sm" color="danger" variant="flat" onPress={() => setReload((v) => v + 1)}>
              重试
            </Button>
          }
        />
      )}
      {items && space ? (
        <>
          <section aria-label="项目列表" className="grid min-w-0 gap-3">
            {items.length === 0 ? (
              <Card shadow="none" className="border border-divider">
                <CardBody className="items-center gap-2 py-12 text-center">
                  <FolderOpen size={28} className="text-default-500" aria-hidden />
                  <h2 className="text-lg font-semibold">暂无项目</h2>
                  <p className="text-sm text-default-600">新建项目后即可记录收集进度或导入 Wiki 手账。</p>
                </CardBody>
              </Card>
            ) : (
              items.map((item) => (
                <Card key={item.id} shadow="none" className="border border-divider">
                  <CardBody className="flex-row items-center gap-1 p-2">
                    <Button
                      variant="light"
                      className="h-auto min-w-0 flex-1 justify-start gap-3 whitespace-normal p-2 text-left"
                      onPress={() => navigate('/projects/' + encodeURIComponent(item.id))}
                    >
                      <Folder size={22} aria-hidden className="shrink-0 text-default-500" />
                      <span className="grid min-w-0 flex-1 gap-1">
                        <strong className="truncate text-base">{item.name}</strong>
                        <span className="text-small text-default-600">
                          {item.assetCount} 份素材 · 已收集 {item.collectedCount} 项 ·{' '}
                          {formatBytes(item.bytes.total)}
                        </span>
                        <span className="text-tiny text-default-500">
                          创建于 {new Date(item.createdAt).toLocaleString()}
                        </span>
                      </span>
                      <ChevronRight size={16} aria-hidden className="shrink-0 text-default-500" />
                    </Button>
                    <Button
                      variant="light"
                      color="danger"
                      isIconOnly
                      aria-label={'删除项目 ' + item.name}
                      isDisabled={!!busy}
                      onPress={() => setSelected(item)}
                    >
                      <Trash2 size={16} />
                    </Button>
                  </CardBody>
                </Card>
              ))
            )}
          </section>
          <Card shadow="none" className="border border-divider">
            <CardBody className="gap-4 p-5">
              <h2 className="text-lg font-semibold">本地存储</h2>
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                {(
                  [
                    ['项目合计', total],
                    ['共享模型', space.models],
                    ['图鉴数据', space.catalogs],
                  ] as const
                ).map(([label, bytes]) => (
                  <div key={label}>
                    <dt className="text-sm text-default-600">{label}</dt>
                    <dd className="font-semibold tabular-nums">{formatBytes(bytes)}</dd>
                  </div>
                ))}
              </dl>
              {space.quota != null && space.quota > 0 && space.usage != null && (
                <>
                  <Divider />
                  <Progress
                    size="sm"
                    aria-label="浏览器估算占用"
                    label="浏览器估算占用"
                    value={Math.min(100, (space.usage / space.quota) * 100)}
                    showValueLabel
                    valueLabel={formatBytes(space.usage) + ' / ' + formatBytes(space.quota)}
                  />
                </>
              )}
            </CardBody>
          </Card>
        </>
      ) : (
        !error && <Spinner label="读取项目" />
      )}
      <Modal
        isOpen={!!selected}
        onClose={() => {
          if (!busy) setSelected(undefined)
        }}
        isDismissable={!busy}
        isKeyboardDismissDisabled={!!busy}
        placement="auto"
      >
        <ModalContent>
          <ModalHeader>删除项目？</ModalHeader>
          <ModalBody>“{selected?.name}”中的素材、识别证据和收集记录将一并删除。</ModalBody>
          <ModalFooter>
            <Button variant="flat" isDisabled={!!busy} onPress={() => setSelected(undefined)}>
              取消
            </Button>
            <Button color="danger" isLoading={!!busy} onPress={remove}>
              删除项目
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </main>
  )
}
