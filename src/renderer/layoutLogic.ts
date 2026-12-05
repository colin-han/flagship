/**
 * 左右侧栏收起 / 展开（TK-405）：快捷键解析、⇧F12 的联动规则、状态持久化。
 * 状态存 localStorage（与左栏宽度、详情面板比例同一套存法），切换项目、重启 app、热更新 reload 后保持。
 */

/** true = 已收起。 */
export interface PanelsCollapsed {
  left: boolean
  right: boolean
}

export const PANELS_COLLAPSED_KEY = 'flagship.layout.collapsed'
export const DEFAULT_PANELS_COLLAPSED: PanelsCollapsed = { left: false, right: false }

export type LayoutShortcut = 'left' | 'right' | 'both'

type KeyLike = Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>

/**
 * 解析布局快捷键：⌘J 收放左栏、⌘K 收放右栏、⇧F12 两边一起；其他返回 null。
 * 主修饰键 mac 为 ⌘、其他平台为 Ctrl（mac 上 ⌃J / ⌃K 不占用）；多按了 ⌥ / ⇧ 等修饰键不算。用 `code` 判断。
 */
export function layoutShortcut(e: KeyLike, isMac: boolean): LayoutShortcut | null {
  if (e.code === 'F12') return e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey ? 'both' : null
  if (!(isMac ? e.metaKey : e.ctrlKey)) return null
  if (e.altKey || e.shiftKey || (isMac && e.ctrlKey)) return null
  if (e.code === 'KeyJ') return 'left'
  if (e.code === 'KeyK') return 'right'
  return null
}

/** ⇧F12：两栏只要有一边展开着，就把两边都收起；两边都收起时，两边都展开。 */
export function toggleBoth(s: PanelsCollapsed): PanelsCollapsed {
  const allCollapsed = s.left && s.right
  return { left: !allCollapsed, right: !allCollapsed }
}

/** 应用一个布局快捷键，返回新状态。 */
export function applyLayoutShortcut(s: PanelsCollapsed, action: LayoutShortcut): PanelsCollapsed {
  if (action === 'left') return { ...s, left: !s.left }
  if (action === 'right') return { ...s, right: !s.right }
  return toggleBoth(s)
}

/** 解析存储值；缺失 / 非法回到「全部展开」。 */
export function parsePanelsCollapsed(raw: string | null): PanelsCollapsed {
  if (raw === null) return { ...DEFAULT_PANELS_COLLAPSED }
  try {
    const v = JSON.parse(raw) as unknown
    if (typeof v !== 'object' || v === null) return { ...DEFAULT_PANELS_COLLAPSED }
    const o = v as Record<string, unknown>
    return { left: o.left === true, right: o.right === true }
  } catch {
    return { ...DEFAULT_PANELS_COLLAPSED }
  }
}

/** 读取保存的状态；存储不可用（抛错）时全部展开。 */
export function loadPanelsCollapsed(storage: Pick<Storage, 'getItem'>): PanelsCollapsed {
  try {
    return parsePanelsCollapsed(storage.getItem(PANELS_COLLAPSED_KEY))
  } catch {
    return { ...DEFAULT_PANELS_COLLAPSED }
  }
}

export function savePanelsCollapsed(storage: Pick<Storage, 'setItem'>, s: PanelsCollapsed): void {
  try {
    storage.setItem(PANELS_COLLAPSED_KEY, JSON.stringify(s))
  } catch {
    // 存储不可用时只在本次运行内有效
  }
}
