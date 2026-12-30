import { useCallback, useEffect, useRef, useState } from 'react'
import { visibleToolbarCount } from '../sidebarLogic'
import { KbdHint } from './KbdHint'
import { PopMenu, type PopMenuItem } from './PopMenu'

/** 工具栏上的一个图标按钮；放不下时收进「⋯」子菜单（菜单项沿用 testId）。 */
export interface ToolbarEntry {
  id: string
  label: string
  /** 快捷键（如 ⇧⌘O），显示在 tooltip 与子菜单里 */
  shortcut?: string
  /** 悬停提示的补充说明；缺省只显示「名称（快捷键）」 */
  hint?: string
  icon: React.ReactNode
  onClick(): void
  testId?: string
  /** 协调者的开关：点它不算点在浮动窗口外面 */
  coordinatorToggle?: boolean
  /** 有没看过的内容：图标上显示小圆点 */
  unread?: boolean
}

export interface ToolbarPrimary {
  title: string
  /** 主按钮的快捷键提示（按住修饰键时浮出，不占布局） */
  shortcut: string
  onClick(): void
}

/** 图标按钮与「⋯」按钮的宽度、元素间距（px），与 .sidebar-toolbar 样式保持一致。 */
const ITEM_WIDTH = 30
const GAP = 4

function tooltip(e: ToolbarEntry): string {
  const base = e.shortcut ? `${e.label}（${e.shortcut}）` : e.label
  return e.hint ? `${base}：${e.hint}` : base
}

/**
 * 左栏底部的单行工具栏（TK-465）：图标按钮 + 行尾固定的主按钮；
 * 左栏变窄放不下时，从后往前把图标按钮收进「⋯」子菜单。宽度用 ResizeObserver 实时计算。
 */
export function SidebarToolbar({ entries, primary }: { entries: ToolbarEntry[]; primary: ToolbarPrimary }): React.JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const [visible, setVisible] = useState(entries.length)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const count = entries.length

  const measure = useCallback(() => {
    const row = rowRef.current
    const main = primaryRef.current
    if (!row || !main) return
    setVisible(visibleToolbarCount({ container: row.clientWidth, count, item: ITEM_WIDTH, gap: GAP, fixed: main.offsetWidth, more: ITEM_WIDTH }))
  }, [count])

  useEffect(() => {
    const row = rowRef.current
    if (!row) return
    const ro = new ResizeObserver(measure)
    ro.observe(row)
    return () => ro.disconnect()
  }, [measure])

  const shown = entries.slice(0, visible)
  const hidden = entries.slice(visible)
  const menuItems: PopMenuItem[] = hidden.map((e) => ({ key: e.id, label: e.label, icon: e.icon, shortcut: e.shortcut, testId: e.testId, onClick: e.onClick }))

  const openMore = (): void => {
    const r = moreRef.current?.getBoundingClientRect()
    if (!r) return
    // 工具栏在窗口底部：菜单向上展开（PopMenu 会再钳制进窗口内）
    setMenu({ x: r.left, y: r.top - hidden.length * 32 - 12 })
  }

  return (
    <div className="sidebar-toolbar" ref={rowRef} role="toolbar" aria-label="左栏工具栏" data-testid="sidebar-toolbar">
      {shown.map((e) => (
        <button key={e.id} type="button" className="toolbar-icon-btn" title={tooltip(e)} aria-label={e.label} onClick={e.onClick} data-testid={e.testId} data-coordinator-toggle={e.coordinatorToggle || undefined}>
          {e.icon}
          {e.unread ? <span className="unread-dot" data-testid="toolbar-unread" aria-label="未读" /> : null}
        </button>
      ))}
      {hidden.length > 0 ? (
        <button ref={moreRef} type="button" className="toolbar-icon-btn" title="更多" aria-label="更多" aria-haspopup="menu" aria-expanded={menu !== null} onClick={openMore} data-testid="sidebar-toolbar-more">
          <span aria-hidden="true">⋯</span>
        </button>
      ) : null}
      <button ref={primaryRef} type="button" className="btn primary toolbar-primary" title={primary.title} onClick={primary.onClick}>
        ＋ 新项目
        <KbdHint keys={primary.shortcut} className="kbd-hint-inline" />
      </button>
      {menu ? <PopMenu anchor={menu} items={menuItems} onClose={() => setMenu(null)} /> : null}
    </div>
  )
}

function Svg({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  )
}

export const HelpIcon = (): React.JSX.Element => (
  <Svg>
    <circle cx="8" cy="8" r="6.2" />
    <path d="M6.2 6.2a1.9 1.9 0 1 1 2.8 1.7c-.7.4-1 .8-1 1.5" />
    <circle cx="8" cy="11.6" r=".4" fill="currentColor" />
  </Svg>
)
export const OverviewIcon = (): React.JSX.Element => (
  <Svg>
    <rect x="2" y="2" width="5" height="5" rx="1" />
    <rect x="9" y="2" width="5" height="5" rx="1" />
    <rect x="2" y="9" width="5" height="5" rx="1" />
    <rect x="9" y="9" width="5" height="5" rx="1" />
  </Svg>
)
export const CoordinatorIcon = (): React.JSX.Element => (
  <Svg>
    <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />
    <path d="M5.5 7h.01M8 7h.01M10.5 7h.01" />
  </Svg>
)
export const CostIcon = (): React.JSX.Element => (
  <Svg>
    <path d="M2.5 13.5h11" />
    <path d="M4.5 13V8M8 13V3.5M11.5 13V6.5" />
  </Svg>
)
export const SettingsIcon = (): React.JSX.Element => (
  <Svg>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1" />
  </Svg>
)
