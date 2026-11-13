import { useEffect } from 'react'
import { useStore } from './store'

/**
 * 登记"此输入框有未提交内容或进行中的提交"：active 为 true 期间，app 的自动重启会等待。
 * 组件卸载时自动撤销。key 在窗口内唯一（如 main-entry、discussion:D-1、worker-form）。
 * 返回要展开到输入框（或其外层容器）上的属性：造成阻塞时 `.app[data-restart-gate=blocked]` 下会显示橙色外框。
 */
export function useRestartBlocker(key: string, active: boolean): { 'data-restart-blocking'?: 'true' } {
  const set = useStore((s) => s.setRestartBlocker)
  useEffect(() => {
    set(key, active)
    return () => set(key, false)
  }, [key, active, set])
  return active ? { 'data-restart-blocking': 'true' } : {}
}
