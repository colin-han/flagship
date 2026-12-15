import type { Task } from '@shared/types'
import { taskResourceView } from '../resourceLogic'
import { useResources } from '../resourceStore'
import { useStore } from '../store'

/**
 * 任务详情里的资源信息（TK-493）：独占声明与申请状态；因资源让出 / 可独占期结束而挂起的任务显示原因与预计恢复时间。
 * 默认的共享声明、没有申请、也不是因资源挂起时不渲染，界面与以前一致。
 */
export function TaskResourceSection({ t }: { t: Task }): React.JSX.Element | null {
  const snapshot = useResources((s) => s.snapshot)
  const slug = useStore((s) => s.currentSlug)
  const view = taskResourceView(t, slug, snapshot)
  if (!view) return null
  return (
    <div className="task-resource" data-testid="task-resource">
      <div className="task-resource-title">资源</div>
      <div data-testid="task-resource-claim">声明：{view.claim}</div>
      {view.request ? <div data-testid="task-resource-request">独占申请：{view.request}</div> : null}
      {view.waiting ? (
        <div className="task-resource-suspended" data-testid="task-resource-waiting">
          挂起原因：{view.waiting}
        </div>
      ) : null}
      {view.suspended ? (
        <div className="task-resource-suspended" data-testid="task-resource-suspended">
          因资源挂起：{view.suspended.reason}
          {view.suspended.resumeAt ? `；预计 ${view.suspended.resumeAt} 后恢复` : '；资源回到共享后自动恢复'}
        </div>
      ) : null}
    </div>
  )
}
