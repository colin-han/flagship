import { useEffect, type RefObject } from 'react'
import { useStore } from './store'

/**
 * 响应快捷键的聚焦请求（TK-154）：store.focusRequest 指向本输入框（ref）时，聚焦并把光标放到末尾，随后清除请求。
 * 输入框挂载时请求已存在也会生效（先请求、后挂载的场景：切回主入口、打开详情面板）。enabled 为 false 时不处理。
 */
export function useFocusRequest(ref: string, el: RefObject<HTMLTextAreaElement | null>, enabled = true): void {
  const request = useStore((s) => s.focusRequest)
  const clear = useStore((s) => s.clearFocus)
  useEffect(() => {
    if (!enabled || request?.ref !== ref) return
    const ta = el.current
    if (!ta) return
    ta.focus()
    const end = ta.value.length
    ta.setSelectionRange(end, end)
    clear(ref)
  }, [request, ref, el, enabled, clear])
}
