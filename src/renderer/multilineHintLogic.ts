import { isMacPlatform, isMultiline, sendKeyHint, type ComposerKey } from './composerLogic'

/** 「不再显示」偏好的 localStorage 键（所有窗口、所有输入框共用）。 */
export const MULTILINE_HINT_KEY = 'flagship.multilineHintDismissed'

/** 提示停留时长（悬停时暂停计时）。 */
export const MULTILINE_HINT_MS = 2000

/** 本次运行内是否已点过「不再显示」：localStorage 不可用时用它保证本次会话内仍然生效。 */
let sessionDismissed = false

/** 取 localStorage；访问本身可能抛错（隐私窗口、站点数据被清除），抛错时返回 undefined。 */
export function hintStorage(): Storage | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

/** 提示是否已被用户永久关闭。 */
export function isHintDismissed(storage: Storage | undefined): boolean {
  if (sessionDismissed) return true
  try {
    return storage?.getItem(MULTILINE_HINT_KEY) === '1'
  } catch {
    return false
  }
}

/** 记下「不再显示」：内存里立即生效，再尽力写入 localStorage。 */
export function dismissHint(storage: Storage | undefined): void {
  sessionDismissed = true
  try {
    storage?.setItem(MULTILINE_HINT_KEY, '1')
  } catch {
    /* 存储不可用：只在本次会话内生效 */
  }
}

/**
 * 这次按键是否应弹出多行提示：输入框仍是单行（内容里没有换行）时按下 Shift+Enter，即从单行切入多行模式。
 * 已处于多行模式时的 Shift+Enter 不再提示；发送后内容清空、重新进入多行模式时会再次提示。
 */
export function shouldShowHint(key: ComposerKey, value: string, dismissed: boolean): boolean {
  return !dismissed && !key.composing && key.key === 'Enter' && key.shiftKey && !isMultiline(value)
}

/** 提示文字：写明多行模式下的按键，用按键符号（↵ / ⌘↵，与发送按钮的按键提示一致，TK-286 用户留言）。 */
export const multilineHintText = (): string => `进入多行模式，↵ 输入回车，${sendKeyHint('\n', isMacPlatform())} 提交。`
