import type { Task } from '@shared/types'
import { taskResourceView } from '../resourceLogic'
import { useResources } from '../resourceStore'
import { useStore } from '../store'
import { taskConditionNames, taskMutexView } from '../mutexLogic'
import { useNow } from '../useNow'

/** 任务详情里的资源信息：声明、独占申请状态、正在使用和开工前要取得的资源；在等什么见顶部的等待说明。没有相关信息时不渲染。 */
export function TaskResourceSection({ t }: { t: Task }): React.JSX.Element | null {
  const snapshot = useResources((s) => s.snapshot)
  const slug = useStore((s) => s.currentSlug)
  const now = useNow(15_000)
  const view = taskResourceView(t, slug, snapshot)
  const mutex = taskMutexView(t, slug, snapshot?.mutexes, now)
  const condition = taskConditionNames(t, snapshot?.conditions)
  if (!view && !mutex && condition.length === 0) return null
  return (
    <div className="task-resource" data-testid="task-resource">
      <div className="task-resource-title">资源</div>
      {mutex?.holding.map((text) => (
        <div key={text} data-testid="task-mutex-holding">
          正在使用：{text}
        </div>
      ))}
      {condition.length > 0 ? <div data-testid="task-condition-declared">依赖条件：{condition.join('、')}</div> : null}
      {mutex && mutex.declared.length > 0 ? <div data-testid="task-mutex-declared">开工前要取得：{mutex.declared.join('、')}</div> : null}
      {view ? <div data-testid="task-resource-claim">声明：{view.claim}</div> : null}
      {view?.request ? <div data-testid="task-resource-request">独占申请：{view.request}</div> : null}
    </div>
  )
}
