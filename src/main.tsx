/** 在统一的 HeroUI 环境下启动版本检查，再挂载项目工作区。 */
import { HeroUIProvider } from '@heroui/react'
import { createRoot } from 'react-dom/client'
import { BackgroundTasks } from './ui/BackgroundTasks'
import { InitGate } from './ui/InitGate'
import { ReleaseManager } from './ui/ReleaseManager'
import { ThemeSwitch } from './ui/ThemeSwitch'
import { Workspace } from './ui/Workspace'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('页面缺少应用挂载节点')
createRoot(root).render(
  <HeroUIProvider locale="zh-CN" reducedMotion="user">
    <ReleaseManager>
      <InitGate>
        {(catalog) => (
          <>
            <Workspace catalog={catalog} />
            <BackgroundTasks />
          </>
        )}
      </InitGate>
      <ThemeSwitch />
    </ReleaseManager>
  </HeroUIProvider>,
)
