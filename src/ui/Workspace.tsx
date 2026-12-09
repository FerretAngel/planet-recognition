/** 在初始化后的业务路由之间导航，并统一处理离开任务时的草稿确认。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react'
import type { Catalog } from '../catalog'
import { HistoryPage } from './HistoryPage'
import { RecognitionPage } from './RecognitionPage'

/** 当前任务需要由站内操作和浏览器离开事件共同保护的状态。 */
export interface LeaveGuard {
  /** 正在识别或写入时显示的拦截原因。 */
  blocked?: string
  /** 是否有未持久化的人工修改。 */
  dirty: boolean
  /** 等待本地保存完成，失败应抛出错误。 */
  save(): Promise<void>
}

/** 识别页面调用同一拦截流程处理文件切换、JSON 导入和路由跳转。 */
export interface RecognitionPageProps {
  /** 当前应用发布的词库，历史加载后使用其自己的版本。 */
  catalog: Catalog
  /** 业务路由中的历史 ID。 */
  id?: string
  /** 由用户发起的站内导航。 */
  navigate(path: string): void
  /** 同页切换数据前执行拦截。 */
  guarded(action: () => void): void
  /** 登记当前草稿或运行状态，卸载时清空。 */
  setGuard(guard: LeaveGuard | null): void
  /** 切换录屏或成功保存后，保持地址与页面中的任务一致。 */
  replaceTask(id?: string): void
}

/** 呈现历史或识别页面，并在浏览器返回时恢复带草稿的路由。
 * @param {{catalog:Catalog}} props 初始化阶段校验过的词库。
 * @returns {JSX.Element} 当前页面和统一的离开确认。
 */
export function Workspace({ catalog }: { catalog: Catalog }) {
  const [path, setPath] = useState(location.pathname)
  const position = useRef<number>(history.state?.planetIndex ?? 0)
  const current = useRef(path)
  const guard = useRef<LeaveGuard | null>(null)
  const action = useRef<(() => void) | null>(null)
  const restored = useRef(false)
  const allowNext = useRef(false)
  const [prompt, setPrompt] = useState<'blocked' | 'dirty' | null>(null)
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const setGuard = useCallback((value: LeaveGuard | null) => { guard.current = value }, [])
  const guarded = useCallback((next: () => void) => {
    if (guard.current?.blocked) {
      setMessage(guard.current.blocked); setPrompt('blocked'); return
    }
    if (guard.current?.dirty) {
      action.current = next; setMessage(''); setPrompt('dirty'); return
    }
    next()
  }, [])
  const navigate = useCallback((next: string) => guarded(() => {
    if (next === current.current) return
    history.pushState({ planetIndex: ++position.current }, '', next)
    current.current = next; setPath(next)
  }), [guarded])
  const replaceTask = useCallback((id?: string) => {
    const next = id ? '/recognition/' + encodeURIComponent(id) : '/recognition'
    current.current = next
    history.replaceState({ planetIndex: position.current }, '', next)
    setPath(next)
  }, [])
  useEffect(() => {
    history.replaceState({ planetIndex: position.current }, '', location.href)
    const pop = (event: PopStateEvent) => {
      const to = Number(event.state?.planetIndex ?? 0)
      const delta = to - position.current
      if (restored.current) { restored.current = false; return }
      if (!allowNext.current && delta && (guard.current?.blocked || guard.current?.dirty)) {
        restored.current = true
        history.go(-delta)
        guarded(() => { allowNext.current = true; history.go(delta) })
        return
      }
      allowNext.current = false
      position.current = to
      current.current = location.pathname
      setPath(current.current)
    }
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (guard.current?.dirty || guard.current?.blocked) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('popstate', pop)
    window.addEventListener('beforeunload', beforeUnload)
    return () => { window.removeEventListener('popstate', pop); window.removeEventListener('beforeunload', beforeUnload) }
  }, [guarded])
  /** 保存成功或用户主动放弃修改后，再执行原操作。
   * @param {boolean} save 是否先保存草稿。
   * @returns {Promise<void>} 如果保存失败，继续停留在确认弹窗。
   */
  async function leave(save: boolean) {
    setSaving(true)
    try {
      if (save) await guard.current?.save()
      const next = action.current
      action.current = null
      setPrompt(null)
      next?.()
    } catch (error) { setMessage(String(error)) }
    finally { setSaving(false) }
  }
  return <>
    {path === '/history' ? <HistoryPage navigate={navigate} /> :
      <RecognitionPage catalog={catalog} id={/^\/recognition\/([^/]+)\/?$/.exec(path)?.[1]}
        navigate={navigate} guarded={guarded} setGuard={setGuard} replaceTask={replaceTask} />}
    <Modal isOpen={!!prompt} onClose={() => { if (!saving) setPrompt(null) }} placement="auto" isDismissable={!saving} isKeyboardDismissDisabled={saving}><ModalContent>
      <ModalHeader>{prompt === 'blocked' ? '当前任务正在运行' : '保存修改后离开？'}</ModalHeader>
      <ModalBody><p>{message || '当前任务有未保存的结果或修改。'}</p></ModalBody>
      <ModalFooter className="flex-wrap"><Button variant="flat" isDisabled={saving} onPress={() => setPrompt(null)}>{prompt === 'blocked' ? '知道了' : '取消'}</Button>
        {prompt === 'dirty' && <><Button variant="light" color="danger" isDisabled={saving} onPress={() => leave(false)}>放弃并离开</Button>
          <Button color="primary" isLoading={saving} onPress={() => leave(true)}>保存并离开</Button></>}
      </ModalFooter>
    </ModalContent></Modal>
  </>
}
