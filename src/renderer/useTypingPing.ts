import { useEffect, useRef } from 'react'

/**
 * 草稿从空变为非空（用户开始输入，粘贴也算）时通知主进程预唤醒休眠中的 triage / architect / task-manager（TK-295）。
 * 节流在主进程（同项目 2 分钟一次），这里每次空 → 非空都发；挂载时已有的草稿（恢复）不算开始输入；失败静默。
 */
export function useTypingPing(text: string): void {
  const prev = useRef(text)
  useEffect(() => {
    const wasEmpty = prev.current.trim() === ''
    prev.current = text
    if (wasEmpty && text.trim() !== '') void Promise.resolve(window.flagship?.userTyping?.()).catch(() => undefined)
  }, [text])
}
