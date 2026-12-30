import { useState } from 'react'
import type { Task } from '@shared/types'
import { effectiveReleaseBranch } from '@shared/release'
import { tasksCreatedBy, visibleCreatedTasks } from '@shared/createdTasks'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { useWaitOf } from '../useWait'
import { taskStatusText } from '../mainView'

/**
 * 概览里的「创建的任务」区块（TK-304）：列出由某个 Monitor / scheduler 创建的任务，创建时间倒序，默认最近 20 条；
 * 数据取自看板已有的任务列表，随看板刷新。点击条目打开任务详情。
 */
export function CreatedTasksSection({ owners, testId }: { owners: readonly string[]; testId: string }): React.JSX.Element {
  const tasks = useStore((st) => st.tasks)
  const openDetail = useStore((st) => st.openDetail)
  const hasRelease = useStore((st) => effectiveReleaseBranch(st.projects.find((p) => p.slug === st.currentSlug)) !== undefined)
  const allTasks = useStore((st) => st.tasks)
  const waitOf = useWaitOf(useNow())
  const [showAll, setShowAll] = useState(false)
  const all = tasksCreatedBy(tasks, owners)
  const { shown, hidden } = visibleCreatedTasks(all, showAll)
  const created = (t: Task): string => {
    const d = new Date(t.createdAt)
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString()
  }
  return (
    <section className="drawer-section" data-testid={testId}>
      <h4>创建的任务{all.length > 0 ? `（${all.length}）` : ''}</h4>
      {all.length === 0 ? (
        <div className="hint" data-testid="created-tasks-empty">
          还没有创建过任务
        </div>
      ) : (
        <ul className="created-tasks">
          {shown.map((t) => (
            <li key={t.id}>
              <button type="button" className="created-task-row" data-testid="created-task" onClick={() => openDetail(t.id)}>
                <span className="mono item-id">{t.id}</span>
                <span className="created-task-title">{t.title}</span>
                <span className={`tag status-${t.status}`}>{taskStatusText(t, allTasks, hasRelease, waitOf(t))}</span>
                <span className="sch-dim">
                  {t.priority}
                  {t.level !== undefined ? ` · L${t.level}` : ''}
                </span>
                <span className="sch-dim">{created(t)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 ? (
        <button type="button" className="link-btn" data-testid="created-tasks-more" onClick={() => setShowAll(true)}>
          显示全部（{all.length}）
        </button>
      ) : showAll && all.length > 20 ? (
        <button type="button" className="link-btn" onClick={() => setShowAll(false)}>
          收起
        </button>
      ) : null}
    </section>
  )
}
