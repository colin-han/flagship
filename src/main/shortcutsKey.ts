/** `before-input-event` 里用到的按键信息（Electron 的 Input 的子集）。 */
export interface KeyInput {
  type: string
  key: string
  code: string
  isAutoRepeat?: boolean
  meta: boolean
  control: boolean
  alt: boolean
  shift: boolean
}

/**
 * 是否是"打开 / 关闭快捷键列表"的按键 ⌘?（⇧⌘/，TK-173）：按下（非重复）、主修饰键（macOS 为 ⌘，其他平台为 Ctrl）、
 * 没按 ⌥ 和另一个主修饰键，并且产生的字符是 `?`（任何布局），或者是 `/` 键加 ⇧。
 * 不依赖菜单快捷键：macOS 会把 ⇧⌘/ 留给帮助菜单的搜索，菜单 accelerator 可能收不到。
 */
export function isShortcutsKey(input: KeyInput, isMac: boolean): boolean {
  if (input.type !== 'keyDown' || input.isAutoRepeat === true) return false
  const primary = isMac ? input.meta && !input.control : input.control && !input.meta
  if (!primary || input.alt) return false
  return input.key === '?' || (input.code === 'Slash' && input.shift)
}

/**
 * 切换去重：同一窗口在 windowMs 内的重复触发只算一次——before-input-event 与菜单 accelerator 万一都响应了同一次按键，
 * 也不会"开了又关"。返回 true 表示这次应当切换。now 注入便于测试。
 */
export function createToggleGuard(now: () => number, windowMs = 250): (windowId: number) => boolean {
  const last = new Map<number, number>()
  return (windowId) => {
    const t = now()
    const prev = last.get(windowId)
    if (prev !== undefined && t - prev < windowMs) return false
    last.set(windowId, t)
    return true
  }
}
