/** 右下角主题选择，显式选择随本地存储保留，自动模式跟随系统。 */
import { Button, Tab, Tabs } from '@heroui/react'
import { Monitor, Moon, Sun } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

const modes = {
  auto: { label: '自动', Icon: Monitor },
  dark: { label: '深色', Icon: Moon },
  light: { label: '浅色', Icon: Sun },
}
/** 用户选择的外观模式。 */
type Mode = keyof typeof modes

/** 校验首屏及跨标签页读取的主题偏好。
 * @param {string | null | undefined} value 本地存储的原始值。
 * @returns {Mode} 有效模式，首次使用跟随系统。
 */
function readMode(value?: string | null): Mode {
  return value === 'dark' || value === 'light' ? value : 'auto'
}

/** 在鼠标悬停、触摸或键盘操作时展开主题选项。
 * @returns {JSX.Element} 带可访问名称的浮动按钮和三种模式。
 */
export function ThemeSwitch() {
  const [mode, setMode] = useState(() => readMode(document.documentElement.dataset.themeMode))
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  const [open, setOpen] = useState(false)
  const group = useRef<HTMLFieldSetElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const focusTab = useRef(false)
  const focusTrigger = useRef(false)
  const { Icon, label } = dark ? modes.dark : modes.light
  const buttonLabel = '外观模式，当前' + label + (mode === 'auto' ? '，跟随系统' : '')

  useEffect(() => {
    const preference = window.matchMedia('(prefers-color-scheme: dark)')
    /** 将有效主题同步到页面和浏览器工具栏。
     * @returns {void} 更新根节点以覆盖 HeroUI 的 Portal。
     */
    function apply() {
      const dark = mode === 'dark' || (mode === 'auto' && preference.matches)
      const root = document.documentElement
      setDark(dark)
      root.classList.toggle('dark', dark)
      root.classList.toggle('light', !dark)
      root.style.colorScheme = dark ? 'dark' : 'light'
      root.dataset.themeMode = mode
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute('content', dark ? '#18181b' : '#fafafa')
    }
    apply()
    if (preference.addEventListener) preference.addEventListener('change', apply)
    else preference.addListener(apply)
    return () => {
      if (preference.removeEventListener) preference.removeEventListener('change', apply)
      else preference.removeListener(apply)
    }
  }, [mode])

  useEffect(() => {
    /** 接收其他标签页的选择，包括清空本地存储。
     * @param {StorageEvent} event 本源存储变更。
     * @returns {void} 同步当前控件。
     */
    function sync(event: StorageEvent) {
      if (event.key === 'planet-theme' || event.key === null) setMode(readMode(event.newValue))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  useEffect(() => {
    if (!open) return
    /** 点击外部时收起，给目标元素保留焦点。
     * @param {PointerEvent} event 按下的目标。
     * @returns {void} 关闭展开项。
     */
    function outside(event: PointerEvent) {
      if (!group.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  // 触发按钮与页签占用同一位置。仅键盘展开或 Escape 收起时移交焦点。
  useLayoutEffect(() => {
    if (open && focusTab.current) {
      group.current
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus({ preventScroll: true })
      focusTab.current = false
    } else if (!open && focusTrigger.current) {
      trigger.current?.focus({ preventScroll: true })
      focusTrigger.current = false
    }
  }, [open])

  return (
    <fieldset
      aria-label="主题选择"
      ref={group}
      data-expanded={open}
      className="theme-switch border border-divider bg-content1 text-foreground shadow-md"
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') setOpen(true)
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse' && !group.current?.querySelector(':focus-visible')) setOpen(false)
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.stopPropagation()
          focusTrigger.current = true
          setOpen(false)
        }
      }}
    >
      {open ? (
        <Tabs
          size="sm"
          radius="full"
          aria-label="外观模式"
          selectedKey={mode}
          classNames={{
            base: 'theme-options',
            tabList: 'h-full w-full gap-0 bg-transparent p-1 shadow-none',
            tab: 'h-full min-w-0 flex-1 px-1',
            cursor: 'bg-default-200 shadow-none',
          }}
          onSelectionChange={(key) => {
            const next = readMode(String(key))
            setMode(next)
            try {
              localStorage.setItem('planet-theme', next)
            } catch {
              /* 受限存储中保留本页选择。 */
            }
          }}
        >
          {Object.entries(modes).map(([key, option]) => (
            <Tab
              key={key}
              title={
                <span className="flex items-center justify-center gap-1">
                  <option.Icon size={15} aria-hidden />
                  {option.label}
                </span>
              }
            />
          ))}
        </Tabs>
      ) : (
        <Button
          ref={trigger}
          isIconOnly
          radius="full"
          variant="light"
          aria-label={buttonLabel}
          aria-expanded={false}
          className="h-full min-w-0 w-full bg-transparent"
          onFocus={(event) => {
            if (!focusTrigger.current && event.target.matches(':focus-visible')) {
              focusTab.current = true
              setOpen(true)
            }
          }}
          onPress={(event) => {
            focusTab.current = event.pointerType === 'keyboard'
            setOpen(true)
          }}
        >
          <Icon size={19} aria-hidden />
        </Button>
      )}
    </fieldset>
  )
}
