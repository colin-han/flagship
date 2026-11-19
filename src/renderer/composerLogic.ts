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

/** 主入口输入框占位文字：写明目标项目，防止发错项目（TK-135）；Enter 换行、Cmd+Enter 发送、支持 Markdown（TK-150）。 */
export const composerPlaceholder = (projectName: string | undefined): string =>
  projectName ? `发给 ${projectName} 的消息…（支持 Markdown，@ 指名会话，Cmd+Enter 发送）` : '对团队说点什么（支持 Markdown，@ 指名会话，Cmd+Enter 发送）'

export const SEND_BUTTON_TITLE = '发送（Cmd+Enter）'
/** 发送按钮上的快捷键图标（TK-169）：⌘ 与 ↩，一行显示。 */
export const SEND_BUTTON_KEYS = '⌘↩'

export interface ComposerKey {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  /** 输入法组合中（isComposing 或 keyCode 229） */
  composing: boolean
}

/**
 * 主入口输入框 Enter / Tab 的处理（TK-150）：
 * - 输入法组合中一律忽略（选词的 Enter 不算发送）；
 * - @ 选择列表打开时 Enter / Tab 选中候选项；
 * - Cmd+Enter（Windows / Linux 为 Ctrl+Enter）发送；
 * - 其余（含单独的 Enter）保持默认：Enter 插入换行。
 */
export function composerKeyAction(e: ComposerKey, pickerOpen: boolean): 'ignore' | 'pick' | 'send' | 'default' {
  if (e.composing) return 'ignore'
  if (pickerOpen && (e.key === 'Enter' || e.key === 'Tab')) return 'pick'
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) return 'send'
  return 'default'
}

/** 输入框随内容增高，最多 maxLines 行：返回应设置的像素高度与是否需要滚动。 */
export function autoGrowHeight(scrollHeight: number, lineHeightPx: number, maxLines = 12): { height: number; scroll: boolean } {
  const max = lineHeightPx * maxLines
  return scrollHeight > max ? { height: max, scroll: true } : { height: scrollHeight, scroll: false }
}
