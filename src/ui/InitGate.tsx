/** 在业务页面挂载前检查当前版本、浏览器能力以及本地资源。 */
import { Alert, Button, Card, CardBody, Progress } from '@heroui/react'
import { MonitorCheck } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import type { Catalog } from '../catalog'
import { BrowserCompatibilityError, initializeApp } from '../initialization'
import { homeProjectId } from '../projects'
import { useRelease } from './ReleaseManager'

/** 初始化成功后才挂载的业务页面。 */
interface GateProps {
  /** 使用校验通过的图鉴快照渲染业务页面。 */
  children(catalog: Catalog): ReactNode
}

/** 保留原始业务地址，完成初始化后恢复该地址。
 * @param {GateProps} props 业务页面渲染入口。
 * @returns {ReactNode} 初始化状态或业务页面。
 */
export function InitGate({ children }: GateProps) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [message, setMessage] = useState('准备本地识别资源')
  const [error, setError] = useState<Error>()
  const [retry, setRetry] = useState(0)
  const { onReady } = useRelease()
  // biome-ignore lint/correctness/useExhaustiveDependencies: 手动重试时需要取消上轮初始化并重新加载。
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    const path = location.hash.slice(1)
    const destination = /^\/projects(?:\/[^/]+)?\/?$/.test(path)
      ? path
      : (path === '/init' && history.state?.planetTarget) || '/'
    const position = history.state?.planetIndex ?? 0
    history.replaceState({ planetTarget: destination, planetIndex: position }, '', '#/init')
    setError(undefined)
    setMessage('准备本地识别资源')
    const run = async () => {
      const loaded = await initializeApp((step) => {
        if (active) setMessage(step)
      }, controller.signal)
      if (!active) return
      const target = destination === '/' ? '/projects/' + (await homeProjectId(loaded.sha)) : destination
      if (active) {
        history.replaceState({ planetIndex: position }, '', '#' + target)
        setCatalog(loaded)
        onReady()
      }
    }
    run().catch((reason) => {
      if (active) setError(reason instanceof Error ? reason : new Error(String(reason)))
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [retry, onReady])
  if (catalog) return children(catalog)
  const incompatible = error instanceof BrowserCompatibilityError
  return (
    <main className="init-gate mx-auto flex w-full max-w-lg items-center px-5 py-16">
      <Card className="w-full border border-divider" shadow="sm">
        <CardBody className="gap-4 p-6 sm:p-8">
          <div className="flex items-center gap-3 text-default-600">
            <MonitorCheck size={20} aria-hidden />
            <span className="text-sm">星布谷地图鉴助手</span>
          </div>
          <h1 className="text-2xl font-semibold">
            {incompatible ? '当前环境缺少识别能力' : error ? '初始化未完成' : '准备识别环境'}
          </h1>
          {error ? (
            <>
              <Alert
                role="alert"
                color={incompatible ? 'warning' : 'danger'}
                variant="flat"
                title={incompatible ? '请升级或更换 Chromium 或 Safari 浏览器' : '资源或服务暂时不可用'}
                description={
                  incompatible ? (
                    <ul className="list-disc space-y-1 pl-4">
                      {error.reasons.map((reason) => (
                        <li key={reason} className="whitespace-pre-line break-words">
                          {reason}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    error.message
                  )
                }
              />
              <Button className="self-start" color="primary" onPress={() => setRetry((value) => value + 1)}>
                重新检查
              </Button>
            </>
          ) : (
            <>
              <p role="status" className="text-default-600">
                {message}
              </p>
              <Progress size="sm" isIndeterminate aria-label="初始化进度" />
            </>
          )}
        </CardBody>
      </Card>
    </main>
  )
}
