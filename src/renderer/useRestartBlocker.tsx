import { useEffect } from 'react'
import { useStore } from './store'
import { isRestartPending, RESTART_HINT } from './updateLogic'

/**
 * 登记"此输入框有未提交内容或进行中的提交"：active 为 true 期间，app 的自动重启会等待。
 * 组件卸载时自动撤销。key 在窗口内唯一（如 main-entry、discussion:D-1、worker-form）。
 */
export function useRestartBlocker(key: string, active: boolean): void {
  const set = useStore((s) => s.setRestartBlocker)
  useEffect(() => {
    set(key, active)
    return () => set(key, false)
  }, [key, active, set])
}

/** 新版本已就绪、自动重启在等待当前输入时，显示在该输入框上方的小提示。 */
export function RestartHint({ active }: { active: boolean }): React.JSX.Element | null {
  const pending = useStore((s) => isRestartPending(s.updateState))
  if (!active || !pending) return null
  return (
    <div className="restart-hint" role="status">
      {RESTART_HINT}
    </div>
  )
}
