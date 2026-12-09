/** 在统一的 HeroUI 环境下启动版本检查，再挂载识别和历史工作区。 */
import { HeroUIProvider } from '@heroui/react'
import { createRoot } from 'react-dom/client'
import { InitGate } from './ui/InitGate'
import { Workspace } from './ui/Workspace'
import { ThemeSwitch } from './ui/ThemeSwitch'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <HeroUIProvider locale="zh-CN" reducedMotion="user">
    <InitGate>{catalog => <Workspace catalog={catalog} />}</InitGate>
    <ThemeSwitch />
  </HeroUIProvider>,
)
