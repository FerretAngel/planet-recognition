/** 在项目列表和项目详情之间导航，并保护正在识别或写入的项目。 */
import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Catalog } from '../catalog'
import { ProjectPage } from './ProjectPage'
import { ProjectsPage } from './ProjectsPage'

/** 挂载业务路由并在浏览器后退时检查当前项目的后台工作。
 * @param {{catalog: Catalog}} props 初始化阶段确认可用的图鉴快照。
 * @returns {JSX.Element} 项目列表或按 ID 隔离的项目页。
 */
export function Workspace({ catalog }: { catalog: Catalog }) {
  const [path, setPath] = useState(location.hash.slice(1))
  const [notice, setNotice] = useState('')
  const position = useRef<number>(history.state?.planetIndex ?? 0)
  const blocker = useRef('')
  const restoring = useRef(false)
  const setBlock = useCallback((reason: string) => {
    blocker.current = reason
  }, [])
  const navigate = useCallback((next: string) => {
    if (blocker.current) {
      setNotice(blocker.current)
      return
    }
    if (next === location.hash.slice(1)) return
    history.pushState({ planetIndex: ++position.current }, '', `#${next}`)
    setPath(next)
    window.scrollTo(0, 0)
  }, [])
  useEffect(() => {
    history.replaceState({ planetIndex: position.current }, '', location.href)
    /** 返回浏览器原位置，或挂载用户选择的项目地址。
     * @param {PopStateEvent} event 应用内地址及位置。
     * @returns {void} 同步路由。
     */
    function onPop(event: PopStateEvent) {
      if (restoring.current) {
        restoring.current = false
        return
      }
      // 手动更改 hash 也会产生历史记录，为它补上位置以便拦截和恢复导航。
      const next = event.state?.planetIndex ?? position.current + 1
      if (event.state?.planetIndex == null) history.replaceState({ planetIndex: next }, '', location.href)
      if (blocker.current && next !== position.current) {
        restoring.current = true
        history.go(position.current - next)
        setNotice(blocker.current)
        return
      }
      position.current = next
      setPath(location.hash.slice(1))
    }
    /** 离开站点时交由浏览器决定是否展示系统确认。
     * @param {BeforeUnloadEvent} event 关闭或刷新事件。
     * @returns {void} 有写入或识别时阻止直接退出。
     */
    function onLeave(event: BeforeUnloadEvent) {
      if (blocker.current) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('popstate', onPop)
    window.addEventListener('beforeunload', onLeave)
    return () => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('beforeunload', onLeave)
    }
  }, [])
  const id = /^\/projects\/([^/]+)\/?$/.exec(path)?.[1]
  return (
    <>
      {id ? (
        <ProjectPage key={id} id={id} catalog={catalog} navigate={navigate} setBlock={setBlock} />
      ) : (
        <ProjectsPage catalog={catalog} navigate={navigate} />
      )}
      <Modal isOpen={!!notice} onClose={() => setNotice('')} placement="auto">
        <ModalContent>
          <ModalHeader>项目正在处理</ModalHeader>
          <ModalBody>{notice}</ModalBody>
          <ModalFooter>
            <Button color="primary" onPress={() => setNotice('')}>
              知道了
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </>
  )
}
