import { imagePlaceholder } from '@shared/attachments'

/** 文件路径放进文本框时的引用规则：含空白或引号的路径加双引号（内部的 " 与 \ 转义），否则原样。 */
export function quotePath(path: string): string {
  if (!/[\s"'\\]/.test(path)) return path
  return `"${path.replace(/(["\\])/g, '\\$1')}"`
}

/** 多个文件路径以空格分隔。 */
export const formatPaths = (paths: readonly string[]): string => paths.map(quotePath).join(' ')

/**
 * 在光标处（或选区处）插入文本：与前后文字相邻时补一个空格，避免和已有内容粘在一起；
 * 返回新文本与新光标位置（插入内容之后）。
 */
export function insertAtCaret(text: string, start: number, end: number, insert: string): { text: string; caret: number } {
  const before = text.slice(0, start)
  const after = text.slice(end)
  const lead = before !== '' && !/\s$/.test(before) ? ' ' : ''
  const tail = after === '' || !/^\s/.test(after) ? ' ' : ''
  const piece = `${lead}${insert}${tail}`
  return { text: before + piece + after, caret: before.length + piece.length }
}

/** 文本里是否还有该编号的占位符 `[Image #n]`。 */
export const hasPlaceholder = (text: string, n: number): boolean => text.includes(imagePlaceholder(n))

/** 删掉文本中某个占位符（连同它前面的一个空格，避免留下双空格）。 */
export function removePlaceholder(text: string, n: number): string {
  const ph = imagePlaceholder(n)
  const i = text.indexOf(ph)
  if (i < 0) return text
  const from = i > 0 && text[i - 1] === ' ' ? i - 1 : i
  return text.slice(0, from) + text.slice(i + ph.length)
}

/** 用户手动删掉占位符文本时，对应附件同步移除：只保留文本里仍有占位符的附件。无变化时返回原数组。 */
export function syncAttachments<T extends { n: number }>(text: string, attachments: readonly T[]): readonly T[] {
  const kept = attachments.filter((a) => hasPlaceholder(text, a.n))
  return kept.length === attachments.length ? attachments : kept
}

/** 消息内的下一个编号：只增不减（删掉 #1 后新图是 #3 而不是复用 #1，避免占位符与附件错位）。 */
export const nextImageNumber = (issued: number): number => issued + 1

/** 主入口输入框占位文字：用途为先（TK-453），写明目标项目，防止发错项目（TK-135）；Enter 发送、Shift+Enter 换行（TK-150 / TK-255）。 */
export const composerPlaceholder = (projectName: string | undefined): string =>
  projectName
    ? `发给 ${projectName}：描述你想做的事，例如「做一个待办应用」（Enter 发送，Shift+Enter 换行，@ 指名会话）`
    : '描述你想做的事，例如「做一个待办应用」（Enter 发送，Shift+Enter 换行，@ 指名会话）'

/**
 * 多行模式（TK-255）：输入内容里含换行就是多行模式（Shift+Enter 或粘贴多行文本进入；删光换行或发送后清空即回到单行模式）。
 * 不另存隐藏状态，草稿恢复后模式自然一致。
 */
export const isMultiline = (value: string): boolean => value.includes('\n')

/** 当前平台是否 macOS（决定提示里写 ⌘ 还是 Ctrl）。 */
export const isMacPlatform = (): boolean => typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

/** 发送按钮上的按键图标（TK-255）：单行模式 ↵（Enter 发送），多行模式 ⌘↵（非 mac 为 Ctrl↵）。 */
export function sendKeyHint(value: string, mac: boolean): string {
  if (!isMultiline(value)) return '↵'
  return mac ? '⌘↵' : 'Ctrl↵'
}

/** 发送按钮的 tooltip：说明当前模式的规则。label 为按钮动作名（发送 / 留言 / 提交答复）。 */
export function sendButtonTitle(value: string, mac: boolean, label = '发送'): string {
  const mod = mac ? '⌘Enter' : 'Ctrl+Enter'
  return isMultiline(value) ? `${mod} ${label}（多行模式：Enter 换行）` : `Enter ${label}，Shift+Enter 换行（${mod} 也可${label}）`
}

export interface ComposerKey {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  /** 输入法组合中（isComposing 或 keyCode 229） */
  composing: boolean
}

/** 从 React 键盘事件取出 {@link ComposerKey}（输入法组合中的判定集中在这里）。 */
export function composerKeyOf(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; keyCode: number; nativeEvent: { isComposing: boolean } }): ComposerKey {
  return { key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, composing: e.nativeEvent.isComposing || e.keyCode === 229 }
}

/**
 * 输入框的按键规则（TK-150 / TK-255）：
 * - 输入法组合中一律忽略（选词的 Enter 不算发送）；
 * - @ 选择列表打开时 Enter / Tab 选中候选项（pick）；
 * - ⌘Enter（Windows / Linux 为 Ctrl+Enter）在两种模式下都发送；
 * - 单行模式：Enter 发送，内容为空时 Enter 什么也不做（swallow，避免空输入框被换行带入多行模式）；Shift+Enter 保持默认（插入换行，随即进入多行模式）；
 * - 多行模式：Enter 与 Shift+Enter 都保持默认（插入换行）；
 * - 其余按键保持默认。
 * value 为当前输入内容（用来判定模式与是否为空）。
 */
export function composerKeyAction(e: ComposerKey, pickerOpen: boolean, value: string): 'ignore' | 'pick' | 'send' | 'swallow' | 'default' {
  if (e.composing) return 'ignore'
  if (pickerOpen && (e.key === 'Enter' || e.key === 'Tab')) return 'pick'
  if (e.key !== 'Enter') return 'default'
  if (e.metaKey || e.ctrlKey) return 'send'
  if (e.shiftKey || isMultiline(value)) return 'default'
  return value.trim() === '' ? 'swallow' : 'send'
}

/** 输入框随内容增高，最多 maxLines 行：返回应设置的像素高度与是否需要滚动。 */
/**
 * 补全 / 插入后，下一帧是否还应把光标放回 pos（TK-553）。
 * 只有内容仍是补全后的结果、且选区仍是光标（没有被全选或拖选）时才放回：否则用户已经在这一帧里改了内容或选区，
 * 例如 Playwright / 用户的「全选 → 删除」夹在两步之间，把全选收成光标会让删除什么也删不掉。
 */
export const shouldRestoreCaret = (state: { value: string; selectionStart: number; selectionEnd: number }, expectedText: string): boolean =>
  state.value === expectedText && state.selectionStart === state.selectionEnd

export function autoGrowHeight(scrollHeight: number, lineHeightPx: number, maxLines = 12): { height: number; scroll: boolean } {
  const max = lineHeightPx * maxLines
  return scrollHeight > max ? { height: max, scroll: true } : { height: scrollHeight, scroll: false }
}
