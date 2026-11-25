import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { clampMenuPosition } from '../sessionMenu'

export interface PopMenuItem {
  label: string
  onClick(): void
  icon?: React.ReactNode
  active?: boolean
  /** 右侧常驻显示的快捷键提示 */
  shortcut?: string
  /** React key（缺省用 label） */
  key?: string
  /** 点击后不关闭菜单（开关类菜单项） */
  keepOpen?: boolean
  danger?: boolean
  /** 前面画分隔线（危险操作组，TK-282） */
  separator?: boolean
  testId?: string
}

/**
 * 通用的小菜单（浮在最上层，position: fixed，不参与布局）：点外面 / Esc / 滚动 / 缩放关闭；
 * 打开后焦点落在第一项，↑ ↓ 在菜单项间循环移动，Home / End 跳首尾（TK-301）。
 */
export function PopMenu({ anchor, items, onClose }: { anchor: { x: number; y: number }; items: PopMenuItem[]; onClose(): void }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState(anchor)
  useLayoutEffect(() => {
    const el = ref.current
    if (el) setPos(clampMenuPosition(anchor, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }))
  }, [anchor])
  // 菜单内容变化（如消息菜单切到项目列表）后，焦点回到第一项，保证键盘一直可用
  const itemKeys = items.map((it) => it.key ?? it.label).join('\n')
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true })
  }, [itemKeys])
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose()
        return
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
      const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])
      if (buttons.length === 0) return
      e.preventDefault()
      const cur = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : e.key === 'ArrowDown' ? (cur + 1) % buttons.length : (cur <= 0 ? buttons.length : cur) - 1
      buttons[next]?.focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onClose)
    document.addEventListener('scroll', onClose, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('scroll', onClose, true)
    }
  }, [onClose])
  return (
    <div ref={ref} className="context-menu" role="menu" style={{ left: pos.x, top: pos.y }} data-testid="pop-menu">
      {items.map((it) => (
        <Fragment key={it.key ?? it.label}>
          {it.separator ? <div className="context-menu-sep" role="separator" /> : null}
          <button
            type="button"
            role="menuitem"
            className={`context-menu-item${it.icon ? ' with-icon' : ''}${it.active ? ' active' : ''}${it.danger ? ' danger' : ''}`}
            data-testid={it.testId}
            onClick={() => {
              if (!it.keepOpen) onClose()
              it.onClick()
            }}
          >
            {it.icon}
            <span className="context-menu-label">{it.label}</span>
            {it.shortcut ? <span className="context-menu-shortcut">{it.shortcut}</span> : null}
          </button>
        </Fragment>
      ))}
    </div>
  )
}
