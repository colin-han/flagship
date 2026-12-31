/**
 * 文件预览的显示决策（TK-37，本机看板 D-7）：按 FilePreview 的 kind / reason 决定显示什么、
 * 长文本先渲染前 N 行、底部输入框什么时候显示。纯函数，便于单测。
 */
import type { FilePreview } from '@shared/fileRefs'

/** 文本预览一次最多渲染的行数（超过给「显示全部」按钮，避免几千行的 DOM 卡住面板）。 */
export const TEXT_PREVIEW_MAX_LINES = 5000

/** 截断长文本：返回先显示的部分与剩余行数（0 = 全量显示）。 */
export function truncateLines(text: string, max = TEXT_PREVIEW_MAX_LINES): { shown: string; rest: number } {
  const lines = text.split('\n')
  if (lines.length <= max) return { shown: text, rest: 0 }
  return { shown: lines.slice(0, max).join('\n'), rest: lines.length - max }
}

/** 正文显示模式（binary / toolarge 只显示信息与原因，不显示内容）。 */
export type PreviewBodyMode = 'md' | 'html' | 'image' | 'binary' | 'toolarge' | 'text'

export function previewBodyKind(preview: FilePreview): PreviewBodyMode {
  return preview.kind
}

/** 该预览下能否发起 / 续写话题（决定底部输入框）：含不可见字符与超过上限的文件不能（本机看板 D-7）。 */
export const canComposePreview = (preview: FilePreview): boolean => preview.kind !== 'binary' && preview.kind !== 'toolarge'

/** 底部输入框的占位提示：已绑定 → 回复该话题；md / html → 新建绑定话题；其他文件 → 新建带路径的普通话题（D-151）。 */
export function previewHint(bound: boolean, bindable: boolean): string {
  if (bound) return '回复该文件关联的话题（支持 Markdown，可粘贴图片，Enter 发送，Shift+Enter 换行）'
  if (bindable) return '输入后将新建绑定该文件的话题（Enter 发送，Shift+Enter 换行）'
  return '输入后将新建一个带文件路径的普通话题（只有 md / html 能绑定话题，Enter 发送，Shift+Enter 换行）'
}
