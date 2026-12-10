import { useResources } from '../resourceStore'
import { statusBarView } from '../resourceLogic'
import { useNow } from '../useNow'
import { useStore } from '../store'

/**
 * 标题栏资源徽标的浮层内容（TK-493 / TK-498）：本机计算资源不在共享状态（让出中 / 独占中 / 即将到期）时显示完整状态文字，
 * 「查看」打开「设置 → 资源」。共享状态不渲染任何东西。
 */
export function ResourceStatusPanel(): React.JSX.Element | null {
  const snapshot = useResources((s) => s.snapshot)
  const openAt = useStore((s) => s.openSettingsAt)
  const now = useNow(15_000)
  const view = statusBarView(snapshot, now)
  if (!view) return null
  return (
    <div className="update-banner" data-testid="resource-panel" data-kind={view.kind}>
      <span>{view.text}</span>
      <span className="update-banner-actions">
        <button type="button" className="btn small primary" data-popover-close onClick={() => openAt('resources')} title="打开「设置 → 资源」">
          查看
        </button>
      </span>
    </div>
  )
}
