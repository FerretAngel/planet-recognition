/** 应用启动、安装、关于和手动更新共用的版本入口。 */
import {
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Progress,
  Spinner,
} from '@heroui/react'
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react'
import history from '../pwa/releases.json'
import {
  base,
  checkLatest,
  compareVersion,
  currentBuild,
  currentVersion,
  type Publication,
  prepareRelease,
  type Release,
} from '../pwa/update'
import { background } from '../tasks/background'

/** Chromium 提供的一次性系统安装请求。 */
interface InstallPrompt extends Event {
  /** 由用户手势打开系统安装界面。 */
  prompt(): Promise<void>
}
const context = createContext({ openAbout: () => {}, onReady: () => {} })
const key = 'planet:release:' + base
const localPublication = { version: currentVersion, build: currentBuild, releases: history }

/** 读取或写入此部署的提示记录，浏览器限制存储时仍能打开项目。
 * @param {'localStorage'|'sessionStorage'} store 记录的生命周期。
 * @param {string} field 记录用途。
 * @param {string} [value] 提供时写入新值。
 * @returns {string} 已记录的版本或空字符串。
 */
function record(store: 'localStorage' | 'sessionStorage', field: string, value?: string): string {
  try {
    if (value !== undefined) window[store].setItem(key + field, value)
    return window[store].getItem(key + field) || ''
  } catch {
    return ''
  }
}

/** 获取版本弹窗入口和启动成功回调。
 * @returns {{openAbout:()=>void,onReady:()=>void}} 页面可使用的两个事件。
 */
export function useRelease() {
  return useContext(context)
}

/** 列出每个版本的发布日期和面向玩家的变更。
 * @param {{entries: Release[]}} props 按时间倒序的日志。
 * @returns {ReactNode} 每一版的完整变更记录。
 */
function Notes({ entries }: { entries: Release[] }) {
  return (
    <div className="grid gap-4">
      {entries.map((r) => (
        <section key={r.version}>
          <h3 className="flex items-baseline gap-3 font-semibold">
            v{r.version}
            <span className="text-small font-normal text-default-500">{r.date || '初始版本'}</span>
          </h3>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
            {r.changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

/** 协调版本提示和离线准备，首次启动和更新失败都保留本地项目入口。
 * @param {{children:ReactNode}} props 完成版本检查后启动的工作区。
 * @returns {ReactNode} 工作区和全局版本对话框。
 */
export function ReleaseManager({ children }: { children: ReactNode }) {
  const [screen, setScreen] = useState<'about' | 'offer' | 'busy' | 'updated' | null>(null)
  const [started, setStarted] = useState(false)
  const [target, setTarget] = useState<Publication>(localPublication)
  const [message, setMessage] = useState('')
  const [offline, setOffline] = useState('正在准备离线资源')
  const [checking, setChecking] = useState(false)
  const [install, setInstall] = useState<InstallPrompt>()
  const [installed, setInstalled] = useState(
    () =>
      matchMedia('(display-mode: standalone)').matches ||
      !!(navigator as Navigator & { standalone?: boolean }).standalone,
  )
  const previous = useRef('')
  const seen = useRef('')
  const busy = useRef(false)
  const ready = useRef(false)

  useEffect(() => {
    let alive = true
    /** 保存系统发出的安装邀请，供「关于」中的按钮使用。 */
    function canInstall(e: Event) {
      e.preventDefault()
      setInstall(e as InstallPrompt)
    }
    /** 系统确认安装完成后更新状态。 */
    function didInstall() {
      setInstalled(true)
      setInstall(undefined)
    }
    window.addEventListener('beforeinstallprompt', canInstall)
    window.addEventListener('appinstalled', didInstall)
    /** 识别从旧版迁移的项目，读取在线公告后决定是否显示版本差异。
     * @returns {Promise<void>} 已进入工作区或等待更新确认。
     */
    async function start() {
      previous.current = record('localStorage', ':last')
      if (!previous.current && typeof globalThis.indexedDB?.databases === 'function') {
        const dbs = await indexedDB.databases().catch(() => [])
        if (dbs.some((db) => db.name === 'planet-project-catalog')) previous.current = '0.1.0'
      }
      const info = import.meta.env.DEV ? localPublication : await checkLatest().catch(() => undefined)
      if (!alive) return
      if (
        info &&
        compareVersion(info.version, currentVersion) > 0 &&
        record('sessionStorage', ':later') !== info.version
      ) {
        seen.current = previous.current || currentVersion
        setTarget(info)
        setScreen('offer')
      } else setStarted(true)
    }
    void start().catch(() => {
      if (alive) setStarted(true)
    })
    return () => {
      alive = false
      window.removeEventListener('beforeinstallprompt', canInstall)
      window.removeEventListener('appinstalled', didInstall)
    }
  }, [])

  // 更新对话框由 HeroUI 挂载到 body。准备期间屏蔽其余页面的焦点、点击和快捷键入口。
  useEffect(() => {
    if (screen !== 'busy') return
    const backgroundNodes = document.querySelectorAll<HTMLElement>('#root, .project-source')
    for (const node of backgroundNodes) node.inert = true
    return () => {
      for (const node of backgroundNodes) node.inert = false
    }
  }, [screen])

  const onReady = useCallback(() => {
    if (ready.current) return
    ready.current = true
    const last = previous.current
    if (
      last &&
      compareVersion(currentVersion, last) > 0 &&
      record('sessionStorage', ':accepted') !== currentVersion &&
      !seen.current
    ) {
      seen.current = last
      setTarget(localPublication)
      setScreen('updated')
    }
    // 其他标签页可能在本页初始化期间已经启动了更新的版本。
    if (compareVersion(currentVersion, record('localStorage', ':last')) > 0)
      record('localStorage', ':last', currentVersion)
    record('sessionStorage', ':accepted', '')
    if (record('sessionStorage', ':later') === currentVersion) record('sessionStorage', ':later', '')
    if (import.meta.env.DEV) {
      setOffline('开发模式')
      return
    }
    void prepareRelease(localPublication, () => {}, true)
      .then((ok) => {
        setOffline(ok ? '离线识别已就绪' : '此版本的离线资源未就绪')
        if (ok) navigator.serviceWorker.controller?.postMessage({ type: 'cleanup', build: currentBuild })
      })
      .catch(() => setOffline('离线资源未就绪，可联网后重新打开应用'))
  }, [])

  /** 关闭当前提示，稍后仍可在「关于」主动检查。
   * @returns {void} 恢复当前版本的工作区。
   */
  function close() {
    if (busy.current) return
    if (screen === 'offer') record('sessionStorage', ':later', target.version)
    setScreen(null)
    setMessage('')
    setStarted(true)
  }

  /** 从「关于」读取在线公告。
   * @returns {Promise<void>} 有新版则切换到更新确认界面。
   */
  async function check() {
    setChecking(true)
    setMessage('')
    try {
      const info = import.meta.env.DEV ? localPublication : await checkLatest()
      if (compareVersion(info.version, currentVersion) > 0) {
        seen.current = currentVersion
        setTarget(info)
        setScreen('offer')
      } else setMessage('当前已是最新版本')
    } catch {
      setMessage('无法连接版本服务，请检查网络后重试。')
    } finally {
      setChecking(false)
    }
  }

  /** 用户确认后暂停领取任务，保存进度并切换到完整的新版本。
   * @returns {Promise<void>} 成功时自动重启，失败时恢复操作。
   */
  async function update() {
    if (busy.current) return
    busy.current = true
    setScreen('busy')
    setMessage('正在保存当前任务')
    try {
      await background.prepareUpdate()
      const latest = await checkLatest()
      if (latest.build !== target.build) {
        await background.resumeAfterUpdate()
        if (compareVersion(latest.version, currentVersion) > 0) {
          setTarget(latest)
          setScreen('offer')
          setMessage('发布信息已变化，请查看最新日志后确认。')
        } else {
          setScreen('about')
          setMessage('当前已是最新版本')
          setStarted(true)
        }
        busy.current = false
        return
      }
      await prepareRelease(target, setMessage)
      record('sessionStorage', ':accepted', target.version)
      setMessage('更新已准备好，正在重启')
      location.reload()
    } catch (error) {
      busy.current = false
      await background.resumeAfterUpdate().catch(() => {})
      setMessage('更新未完成。' + (error instanceof Error ? error.message : String(error)))
      setScreen('offer')
    }
  }
  const entries = target.releases.filter(
    (r) =>
      compareVersion(r.version, seen.current || currentVersion) > 0 &&
      compareVersion(r.version, target.version) <= 0,
  )
  return (
    <context.Provider
      value={{
        openAbout: () => {
          setMessage('')
          setScreen('about')
        },
        onReady,
      }}
    >
      {started
        ? children
        : !screen && (
            <main className="init-gate flex items-center justify-center">
              <Spinner label="正在检查版本" />
            </main>
          )}
      <Modal
        isOpen={!!screen}
        onClose={close}
        isDismissable={!checking && screen !== 'busy'}
        isKeyboardDismissDisabled={checking || screen === 'busy'}
        hideCloseButton={screen === 'busy' || checking}
        scrollBehavior="inside"
        placement="center"
        size="lg"
      >
        <ModalContent>
          <ModalHeader>
            {screen === 'about'
              ? '关于图鉴助手'
              : screen === 'updated'
                ? '已更新至 v' + currentVersion
                : screen === 'busy'
                  ? '正在更新至 v' + target.version
                  : '有新版本 v' + target.version}
          </ModalHeader>
          <ModalBody className="gap-5">
            {screen === 'about' ? (
              <>
                <div className="flex items-center gap-3">
                  <img
                    src={base + 'icons/icon-192.png'}
                    width="52"
                    height="52"
                    alt=""
                    className="rounded-xl"
                  />
                  <div>
                    <h2 className="font-semibold">星布谷地图鉴助手</h2>
                    <p className="text-sm text-default-600">
                      v{currentVersion} · {offline}
                    </p>
                  </div>
                </div>
                <p>
                  为了省去整理《星布谷地》图鉴时逐项勾选的工夫，助手把录屏和截图整理成可校对的收集清单。素材和识别结果都保存在当前浏览器。
                </p>
                <section>
                  <h2 className="mb-1 font-semibold">如何识别</h2>
                  <p>
                    逐帧读取名称，先精确匹配图鉴词库，再用模糊匹配纠正错字。结合分类确定条目后，按文字置信度保留证据。置信度足够高且图标为彩色时，自动标记为已收集。
                  </p>
                </section>
                <section>
                  <h2 className="mb-1 font-semibold">安装到设备</h2>
                  {installed ? (
                    '已作为应用安装'
                  ) : install ? (
                    <Button
                      size="sm"
                      variant="flat"
                      onPress={() => {
                        void install.prompt().catch(() => setMessage('请使用浏览器菜单安装'))
                        setInstall(undefined)
                      }}
                    >
                      安装应用
                    </Button>
                  ) : (
                    <p>在支持安装的浏览器菜单中选择「安装应用」或「添加到主屏幕」。</p>
                  )}
                </section>
                <section className="border-t border-divider pt-4">
                  <h2 className="mb-3 font-semibold">更新日志</h2>
                  <Notes entries={history} />
                </section>
              </>
            ) : screen === 'busy' ? (
              <>
                <p role="status">{message}</p>
                <Progress size="sm" aria-label="准备更新" isIndeterminate />
                <p className="text-sm text-default-600">请保持页面打开，完成后将自动回到当前位置。</p>
              </>
            ) : (
              <>
                {screen === 'offer' && (
                  <p className="text-sm text-default-600">
                    当前版本 v{currentVersion}。点击更新会保存任务、下载新版并自动重启。
                  </p>
                )}
                <Notes entries={entries} />
              </>
            )}
            {screen === 'offer' && message && (
              <p role="status" className="text-sm">
                {message}
              </p>
            )}
          </ModalBody>
          {screen !== 'busy' && (
            <ModalFooter className="flex-wrap">
              {screen === 'about' && (
                <>
                  <p role="status" aria-atomic="true" className="w-full text-sm empty:hidden">
                    {message}
                  </p>
                  <Button variant="flat" isLoading={checking} isDisabled={checking} onPress={check}>
                    {checking ? '正在检查更新…' : '检查更新'}
                  </Button>
                </>
              )}
              {screen === 'offer' ? (
                <>
                  <Button variant="flat" onPress={close}>
                    稍后
                  </Button>
                  <Button color="primary" onPress={update}>
                    更新
                  </Button>
                </>
              ) : (
                <Button color="primary" isDisabled={checking} onPress={close}>
                  关闭
                </Button>
              )}
            </ModalFooter>
          )}
        </ModalContent>
      </Modal>
    </context.Provider>
  )
}
