import { useEffect, useState } from 'react'
import { SUB_REPO_STATE_LABEL, type SubRepoChangeView } from '@shared/subRepos'
import type { Task } from '@shared/types'
import { errMsg } from '../newProjectLogic'
import { CommitCopy } from './TaskChangesSection'

/** 任务改过的子仓库，以及各自是否已合入；没有改动不显示。 */
export function TaskSubRepos({ t }: { t: Task }): React.JSX.Element | null {
  const has = (t.subRepoChanges?.length ?? 0) > 0
  const [list, setList] = useState<SubRepoChangeView[]>()
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!has) return
    let alive = true
    window.flagship
      .taskSubRepos(t.id)
      .then((l) => {
        if (!alive) return
        setList(l)
        setError(null)
      })
      .catch((e: unknown) => alive && setError(errMsg(e)))
    return () => {
      alive = false
    }
  }, [t.id, t.updatedAt, has])
  if (!has) return null
  const rows: Array<Omit<SubRepoChangeView, 'state'> & { state?: SubRepoChangeView['state'] }> = list ?? t.subRepoChanges ?? []
  return (
    <div className="task-sub-repos" data-testid="task-sub-repos">
      <div className="field-label">子仓库改动</div>
      <ul>
        {rows.map((r) => (
          <li key={r.path} data-state={r.state}>
            <span className="mono">{r.path}</span>
            <CommitCopy hash={r.commit} short={r.commit.slice(0, 7)} />
            <span className="hint">→ {r.branch}</span>
            {r.state ? (
              <span className="sub-repo-state" title={r.detail}>
                {SUB_REPO_STATE_LABEL[r.state]}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {t.subRepoWaiver !== undefined ? <div className="hint">放行理由：{t.subRepoWaiver}</div> : null}
      {error ? <div className="composer-error">读取合入情况失败：{error}</div> : null}
    </div>
  )
}
