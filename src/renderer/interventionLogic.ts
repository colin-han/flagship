/** 终端干预状态机（TK-87）：同一时刻至多干预一个会话；不持久化。 */
export type InterventionState = string | null

export type InterventionAction =
  | { type: 'enter'; session: string }
  | { type: 'end' }
  /** 视图切换：当前查看的会话（或其他视图 = null）；离开被干预的会话就自动结束 */
  | { type: 'view'; session: string | null }
  /** 窗口（重新）加载 / 重启：复位 */
  | { type: 'reset' }

export function reduceIntervention(state: InterventionState, a: InterventionAction): InterventionState {
  switch (a.type) {
    case 'enter':
      return a.session
    case 'end':
    case 'reset':
      return null
    case 'view':
      return state !== null && a.session !== state ? null : state
  }
}

/** 快捷键 Cmd+Shift+I（仅 macOS 的 Cmd：Windows / Linux 的 Ctrl+Shift+I 是开发者工具）。 */
export function isInterveneShortcut(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key'>): boolean {
  return e.metaKey && !e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'i'
}

/**
 * ⌃C（Ctrl+C）：干预中结束干预（TK-322）。只在干预状态生效，在终端把按键发给 pty 之前拦截。
 * 取舍（用户明确要求）：拦截后，干预期间 ⌃C **不会再发给 claude**——claude 里 ⌃C 是"清空输入 / 连按两次退出"，
 * 要打断生成仍可用 Esc。⌘C（复制）与 ⇧⌘I 不受影响；只读状态下 ⌃C 照旧不处理。
 */
export function isEndInterveneKey(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key'>): boolean {
  return e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c'
}

/** 终端是否应拦截这个按键（不发给 pty）并结束干预：仅干预中的 ⌃C。 */
export function shouldEndInterveneOnKey(intervening: boolean, e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key'>): boolean {
  return intervening && isEndInterveneKey(e)
}

/** store.selected 的「合并」页面（TK-594）：会话名由项目 slug 与角色拼成，不含 @ */
export const MERGE_PAGE = '@merge'
/** store.selected 的「全量测试」页面 */
export const FULL_TEST_PAGE = '@full-test'
/** 选中的是 app 自己的页面，不是会话 */
export const isAppPage = (selected: string): boolean => selected === MERGE_PAGE || selected === FULL_TEST_PAGE

/** 当前视图（决定 Esc 收起详情面板后焦点去哪）。 */
export interface FocusView {
  /** 是否有打开的项目 */
  hasProject: boolean
  /** 'main' = 主入口，isAppPage = 合并、全量测试页面，其余为会话名（终端） */
  selected: string
  /** 正在干预的会话名（无则 null） */
  intervening: string | null
  /** 设置 / 新建项目 / 项目设置等覆盖中间区域的视图是否打开 */
  overlayOpen: boolean
}

/**
 * Esc 收起详情面板后的焦点去向（TK-322，只限详情面板打开时按 Esc 这条路径，点击面板外不处理）：
 * - main-input：主入口，聚焦输入框（光标在末尾，草稿保留）；
 * - back-to-main：只读终端，切回主入口并聚焦输入框；
 * - terminal：正在干预的终端，保持干预，焦点回到该终端；
 * - none：其他视图（设置等），行为不变。
 */
export type EscFocusTarget = 'main-input' | 'back-to-main' | 'terminal' | 'none'
export function escFocusTarget(v: FocusView): EscFocusTarget {
  if (!v.hasProject || v.overlayOpen || isAppPage(v.selected)) return 'none'
  if (v.selected === 'main') return 'main-input'
  return v.intervening === v.selected ? 'terminal' : 'back-to-main'
}

/**
 * 只读终端里按 Esc：不管详情面板开没开，都切回主入口并聚焦输入框（TK-322 用户补充）。
 * 干预中的 Esc 照常发给 claude（打断生成），不拦截；别处已处理（defaultPrevented）、焦点在终端以外的输入框里、或有对话框打开时不抢。
 */
export function escLeavesReadonlyTerminal(a: { intervening: boolean; key: string; defaultPrevented: boolean; editableOutsideTerminal: boolean; dialogOpen: boolean }): boolean {
  return a.key === 'Escape' && !a.intervening && !a.defaultPrevented && !a.editableOutsideTerminal && !a.dialogOpen
}

/** 聚焦终端的请求 ref（store.focusRequest）。 */
export const terminalFocusRef = (session: string): string => `terminal:${session}`

/** 提示条文案。 */
export function interventionBar(session: string, intervening: boolean): { text: string; button: string } {
  return intervening
    ? { text: `干预中 · 你的输入会直接发给 ${session}`, button: '结束干预' }
    : { text: `只读 · 正在观察 ${session}`, button: '我要干预' }
}
