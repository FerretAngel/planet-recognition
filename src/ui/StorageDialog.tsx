/** 展示项目的逻辑空间分布，并在单独确认后清理指定数据。 */
import { Alert, Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react'
import { ChevronDown, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { type CleanupTarget, cleanProjectData, type LoadedAsset, type ProjectSummary } from '../projects'
import { formatBytes } from './ProjectsPage'

/** 空间管理使用当前项目的已提交摘要与原件信息。 */
interface StorageProps {
  /** 当前项目的空间和版本。 */
  project: ProjectSummary
  /** 项目素材与本机原件。 */
  assets: readonly LoadedAsset[]
  /** 识别、写入或待保存时仅允许查看。 */
  blocked: boolean
  /** 退出管理。 */
  onClose(): void
}

const categories = [
  ['originals', '原始素材', 'bg-primary'],
  ['evidence', '识别证据', 'bg-secondary'],
  ['automatic', '识别结果', 'bg-success'],
  ['manual', '手动标记', 'bg-warning'],
  ['metadata', '基本信息', 'bg-default-400'],
] as const
const deletionDetails = {
  evidence: '删除所有逐帧记录和对应的结果画面，保留收集状态。',
  automatic: '清除自动收集状态，保留识别证据和手动标记。',
  manual: '清除手动收集和取消记录，条目恢复到当前自动识别状态。',
}
const rowLayout =
  'grid min-h-11 w-full grid-cols-[minmax(0,1fr)_4.75rem_3.25rem_2rem] items-center gap-1.5 px-1 text-small tabular-nums'

/** 在一个弹窗内从空间概览进入删除确认。
 * @param {StorageProps} props 项目快照、素材及关闭操作。
 * @returns {JSX.Element} 空间占比、清理选项或第二步确认。
 */
export function StorageDialog({ project, assets, blocked, onClose }: StorageProps) {
  const [selection, setSelection] = useState<{
    target: CleanupTarget
    title: string
    detail: string
    bytes: number
    revision: number
  }>()
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const { bytes } = project
  const originals = assets.filter((asset) => asset.original)

  /** 只提交用户在确认页上看到的操作，事务完成后刷新当前地址。
   * @returns {Promise<void>} 失败时在原弹窗显示原因。
   */
  async function confirm() {
    if (!selection || saving || blocked) return
    setSaving(true)
    setError('')
    try {
      await cleanProjectData(project.id, selection.target, selection.revision)
      window.location.reload()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setSaving(false)
    }
  }
  return (
    <Modal
      isOpen
      placement="auto"
      size="lg"
      scrollBehavior="inside"
      isDismissable={!saving}
      isKeyboardDismissDisabled={saving}
      hideCloseButton={saving}
      onClose={onClose}
    >
      <ModalContent>
        <ModalHeader>{selection ? selection.title + '？' : '空间管理'}</ModalHeader>
        <ModalBody className="gap-4">
          {selection ? (
            <>
              <p className="break-words">项目「{project.name}」</p>
              <p className="break-words">{selection.detail}</p>
              <p className="text-small text-default-600">
                预计释放 {formatBytes(selection.bytes)}。删除成功后将刷新项目。
              </p>
            </>
          ) : (
            <>
              <section aria-label="空间分布">
                <p className="mb-2 text-small text-default-600">
                  项目占用{' '}
                  <strong className="ml-1 text-xl tabular-nums text-foreground">
                    {formatBytes(bytes.total)}
                  </strong>
                </p>
                <div aria-hidden="true" className="flex h-6 overflow-hidden rounded-medium bg-default-100">
                  {categories.map(([key, , color]) => (
                    <span
                      key={key}
                      className={color}
                      style={{ width: (bytes.total ? (100 * bytes[key]) / bytes.total : 0) + '%' }}
                    />
                  ))}
                </div>
                <ul className="mt-3 divide-y divide-divider">
                  {categories.map(([key, name, color]) => {
                    const percent = bytes.total ? (100 * bytes[key]) / bytes.total : 0
                    const values = (
                      <>
                        <span className="flex min-w-0 items-center gap-2 text-left">
                          <span aria-hidden="true" className={'size-2 shrink-0 rounded-full ' + color} />
                          {name}
                        </span>
                        <span className="text-right">{formatBytes(bytes[key])}</span>
                        <span className="text-right text-default-600">
                          {percent > 0 && percent < 0.1 ? '<0.1' : Number(percent.toFixed(1))}%
                        </span>
                      </>
                    )
                    if (key === 'originals')
                      return (
                        <li key={key}>
                          <Button
                            variant="light"
                            disableRipple
                            className={rowLayout + ' h-auto min-w-0 rounded-medium font-normal'}
                            aria-label="原始素材"
                            aria-expanded={expanded}
                            aria-controls="storage-originals"
                            onPress={() => setExpanded((value) => !value)}
                          >
                            {values}
                            <ChevronDown
                              size={16}
                              aria-hidden="true"
                              className={
                                'justify-self-center transition-transform motion-reduce:transition-none' +
                                (expanded ? ' rotate-180' : '')
                              }
                            />
                          </Button>
                          <div id="storage-originals" hidden={!expanded}>
                            {expanded &&
                              (originals.length ? (
                                <ul
                                  aria-label="原始素材明细"
                                  className="mb-2 rounded-medium bg-default-100 px-2"
                                >
                                  {originals.map((asset) => (
                                    <li
                                      key={asset.id}
                                      className="flex items-center gap-2 border-b border-divider py-2 last:border-0"
                                    >
                                      <div className="min-w-0 flex-1">
                                        <p className="break-all text-small font-medium">{asset.name}</p>
                                        <p className="text-tiny leading-relaxed text-default-600">
                                          <time dateTime={new Date(asset.createdAt).toISOString()}>
                                            加入于 {new Date(asset.createdAt).toLocaleString()}
                                          </time>
                                          {' · '}
                                          {formatBytes(asset.size)}
                                          {' · '}
                                          {asset.kind === 'video' ? '视频' : '截图'}
                                        </p>
                                      </div>
                                      <Button
                                        isIconOnly
                                        size="sm"
                                        variant="light"
                                        color="danger"
                                        isDisabled={blocked}
                                        aria-label={'删除原始素材 ' + asset.name}
                                        onPress={() =>
                                          setSelection({
                                            target: { kind: 'original', assetId: asset.id },
                                            title: '删除原始素材',
                                            detail:
                                              '删除「' +
                                              asset.name +
                                              '」的本地原件。保留识别证据和收集状态，重新关联原文件后可回看画面。',
                                            bytes: asset.size,
                                            revision: project.revision,
                                          })
                                        }
                                      >
                                        <Trash2 size={16} />
                                      </Button>
                                    </li>
                                  ))}
                                </ul>
                              ) : (
                                <p className="pb-3 pl-5 text-small text-default-600">没有已保存的原件</p>
                              ))}
                          </div>
                        </li>
                      )
                    return (
                      <li key={key} className={rowLayout}>
                        {values}
                        {key !== 'metadata' && (
                          <Button
                            isIconOnly
                            size="sm"
                            variant="light"
                            color="danger"
                            aria-label={'删除' + name}
                            isDisabled={blocked || !bytes[key]}
                            onPress={() =>
                              setSelection({
                                target: { kind: key },
                                title: '删除' + name,
                                detail: deletionDetails[key],
                                bytes: bytes[key],
                                revision: project.revision,
                              })
                            }
                          >
                            <Trash2 size={16} />
                          </Button>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </section>
            </>
          )}
          {blocked && <p className="text-small text-default-600">请先结束识别并保存项目，再清理空间。</p>}
          {error && <Alert color="danger" role="alert" description={error} />}
        </ModalBody>
        <ModalFooter>
          {selection ? (
            <>
              <Button
                variant="flat"
                isDisabled={saving}
                onPress={() => {
                  setSelection(undefined)
                  setError('')
                }}
              >
                取消
              </Button>
              <Button color="danger" isLoading={saving} isDisabled={blocked || saving} onPress={confirm}>
                确认删除
              </Button>
            </>
          ) : (
            <Button variant="flat" onPress={onClose}>
              关闭
            </Button>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}
