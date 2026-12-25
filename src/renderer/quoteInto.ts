import { appendQuote } from './boardMenu'
import { useStore } from './store'

/** 把一段文字引用进某个输入框的草稿并聚焦；focus = 输入框的聚焦键（详情引用）。 */
export function quoteInto(draftKey: string, focus: string, text: string): void {
  const st = useStore.getState()
  st.setDraft(draftKey, appendQuote(st.drafts[draftKey] ?? '', text))
  st.requestFocus(focus)
}
