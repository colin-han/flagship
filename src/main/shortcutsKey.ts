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
 * 是否是"打开 / 关闭快捷键列表"的按键 ⌘/（TK-174，原 ⌘? 被 macOS 帮助菜单搜索抢占）：按下（非重复）、
 * 主修饰键（macOS 为 ⌘，其他平台为 Ctrl）、没按 ⇧ / ⌥ 和另一个主修饰键，按键是 `/`（`key` 为 / 或 `code` 为 Slash）。
 * 在主进程直接拦截，不依赖菜单 accelerator，输入框聚焦时也能用。
 */
export function isShortcutsKey(input: KeyInput, isMac: boolean): boolean {
  if (input.type !== 'keyDown' || input.isAutoRepeat === true) return false
  const primary = isMac ? input.meta && !input.control : input.control && !input.meta
  if (!primary || input.alt || input.shift) return false
  return input.key === '/' || input.code === 'Slash'
}

/**
 * 是否是 ⌘.（打开 / 关闭当前项目的设置，TK-392）：按下（非重复）、主修饰键、没按 ⇧ / ⌥ 和另一个主修饰键，
 * 按键是 `.`（`key` 为 . 或 `code` 为 Period，兼容非英文键盘布局）。在主进程拦截，输入框聚焦时也能用。
 */
export function isProjectSettingsKey(input: KeyInput, isMac: boolean): boolean {
  if (input.type !== 'keyDown' || input.isAutoRepeat === true) return false
  const primary = isMac ? input.meta && !input.control : input.control && !input.meta
  if (!primary || input.alt || input.shift) return false
  return input.key === '.' || input.code === 'Period'
}

/**
 * 是否是 ⌘P（全局搜索，TK-320）：按下（非重复）、主修饰键、没按 ⇧ / ⌥ 和另一个主修饰键，按键是 P（`code` 为 KeyP，兼容非英文键盘布局）。
 * 在主进程拦截，输入框聚焦时也能用。
 */
export function isSearchKey(input: KeyInput, isMac: boolean): boolean {
  if (input.type !== 'keyDown' || input.isAutoRepeat === true) return false
  const primary = isMac ? input.meta && !input.control : input.control && !input.meta
  if (!primary || input.alt || input.shift) return false
  return input.code === 'KeyP' || input.key.toLowerCase() === 'p'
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
