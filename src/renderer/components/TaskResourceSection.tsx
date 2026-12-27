import type { Task } from '@shared/types'
import { taskResourceView } from '../resourceLogic'
import { useResources } from '../resourceStore'
import { useStore } from '../store'
import { taskConditionLines, taskMutexView } from '../mutexLogic'
import { useNow } from '../useNow'

/**
 * 任务详情里的资源信息（TK-493）：独占声明与申请状态；因资源让出 / 可独占期结束而挂起的任务显示原因与预计恢复时间。
 * 默认的共享声明、没有申请、也不是因资源挂起、与互斥资源无关时不渲染，界面与以前一致。
 * 互斥资源（D-119）：正在使用 / 排队中（谁在用、前面几个、占用检查说明）/ 开工前要取得。
 */
export function TaskResourceSection({ t }: { t: Task }): React.JSX.Element | null {
  const snapshot = useResources((s) => s.snapshot)
  const slug = useStore((s) => s.currentSlug)
  const now = useNow(15_000)
  const view = taskResourceView(t, slug, snapshot)
  const mutex = taskMutexView(t, slug, snapshot?.mutexes, now)
  const condition = taskConditionLines(t, snapshot?.conditions)
  if (!view && !mutex && condition.waiting.length === 0 && condition.declared.length === 0) return null
  return (
    <div className="task-resource" data-testid="task-resource">
      <div className="task-resource-title">资源</div>
      {mutex?.holding.map((text) => (
        <div key={text} data-testid="task-mutex-holding">
          正在使用：{text}
        </div>
      ))}
      {mutex?.waiting.map((text) => (
        <div key={text} className="task-resource-suspended" data-testid="task-mutex-waiting">
          {text}
        </div>
      ))}
      {condition.waiting.map((text) => (
        <div key={text} className="task-resource-suspended" data-testid="task-condition-waiting">
          {text}
        </div>
      ))}
      {condition.declared.length > 0 ? <div data-testid="task-condition-declared">依赖条件：{condition.declared.join('、')}</div> : null}
      {mutex && mutex.declared.length > 0 ? <div data-testid="task-mutex-declared">开工前要取得：{mutex.declared.join('、')}</div> : null}
      {view ? <div data-testid="task-resource-claim">声明：{view.claim}</div> : null}
      {view?.request ? <div data-testid="task-resource-request">独占申请：{view.request}</div> : null}
      {view?.waiting ? (
        <div className="task-resource-suspended" data-testid="task-resource-waiting">
          挂起原因：{view.waiting}
        </div>
      ) : null}
      {view?.suspended ? (
        <div className="task-resource-suspended" data-testid="task-resource-suspended">
          因资源挂起：{view.suspended.reason}
          {view.suspended.resumeAt ? `；预计 ${view.suspended.resumeAt} 后恢复` : '；资源回到共享后自动恢复'}
        </div>
      ) : null}
    </div>
  )
}
