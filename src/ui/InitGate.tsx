/** 在业务页面挂载前检查当前版本、浏览器能力以及本地资源。 */
import { Alert, Button, Card, CardBody, Progress } from '@heroui/react'
import { useEffect, useState, type ReactNode } from 'react'
import type { Catalog } from '../catalog'
import { initializeApp, needsReload } from '../initialization'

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
  const [message, setMessage] = useState('检查应用版本')
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [reload, setReload] = useState(false)
  useEffect(() => {
    let active = true
    const path = location.pathname
    const destination = /^\/(?:history|recognition(?:\/[^/]+)?)\/?$/.test(path) ? path : history.state?.planetTarget || '/recognition'
    const position = history.state?.planetIndex ?? 0
    history.replaceState({ planetTarget: destination, planetIndex: position }, '', '/init')
    setError('')
    setReload(false)
    setMessage('检查应用版本')
    const run = async () => {
      if (await needsReload()) {
        if (active) setReload(true)
        return
      }
      const loaded = await initializeApp(step => { if (active) setMessage(step) })
      if (active) {
        history.replaceState({ planetIndex: position }, '', destination)
        setCatalog(loaded)
      }
    }
    run().catch(reason => { if (active) setError(reason instanceof Error ? reason.message : String(reason)) })
    return () => { active = false }
  }, [retry])
  if (catalog) return children(catalog)
  return <main className="mx-auto flex min-h-dvh max-w-lg items-center px-5 py-8">
    <Card className="w-full"><CardBody className="gap-5 p-6">
      <h1 className="text-2xl font-semibold">星布谷地图鉴助手</h1>
      {reload ? <>
        <p>应用已更新，重新加载后即可使用新版本。</p>
        <Button color="primary" onPress={() => location.reload()}>重新加载</Button>
      </> : error ? <>
        <Alert role="alert" color="danger" description={error} classNames={{ description: 'whitespace-pre-line break-words' }} />
        <Button color="primary" onPress={() => setRetry(value => value + 1)}>重新检查</Button>
      </> : <>
        <p role="status">{message}</p><Progress size="sm" isIndeterminate aria-label="初始化进度" />
      </>}
    </CardBody></Card>
  </main>
}
