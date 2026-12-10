import { useResources } from '../resourceStore'
import { statusBarView } from '../resourceLogic'
import { useNow } from '../useNow'
import { useStore } from '../store'

/**
 * 顶部资源状态条（TK-493）：本机计算资源不在共享状态（让出中 / 独占中 / 即将到期）时显示在窗口顶部，所有项目窗口一致；
 * 点击打开「设置 → 资源」。共享状态不渲染任何东西，界面与以前一致。
 */
export function ResourceStatusBar(): React.JSX.Element | null {
  const snapshot = useResources((s) => s.snapshot)
  const openAt = useStore((s) => s.openSettingsAt)
  const now = useNow(15_000)
  const view = statusBarView(snapshot, now)
  if (!view) return null
  return (
    <button type="button" className="resource-bar" data-testid="resource-bar" data-kind={view.kind} onClick={() => openAt('resources')} title="打开「设置 → 资源」">
      <span className="resource-bar-dot" aria-hidden="true" />
      <span className="resource-bar-text">{view.text}</span>
      <span className="resource-bar-go" aria-hidden="true">
        查看 ›
      </span>
    </button>
  )
}
