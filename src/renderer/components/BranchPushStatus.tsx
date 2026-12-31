import { useEffect, useState } from 'react'
import { PUSH_STATE_LABEL, pushFailed, pushRepoName, pushSkipped, type BranchPushView } from '@shared/branchPush'
import { errMsg } from '../newProjectLogic'

/** 合入后推送工作分支：最近一次的结果，失败时可以重试。onlyProblem = 全部推上去时不显示。 */
export function BranchPushStatus({ slug, onlyProblem }: { slug: string; onlyProblem?: boolean }): React.JSX.Element | null {
  const [view, setView] = useState<BranchPushView | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let pushed = false
    let alive = true
    const off = window.flagship.onBranchPush((v) => {
      pushed = true
      setView(v)
    })
    window.flagship.branchPushView().then((v) => alive && !pushed && setView(v)).catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }, [slug])
  if (!view?.enabled) return null
  const { last } = view
  const failed = pushFailed(last)
  const skipped = pushSkipped(last).length
  if (onlyProblem && !failed && skipped === 0) return null
  const now = view.running ? '正在推送…' : view.waiting
  const retry = (): void => {
    setError(null)
    window.flagship.branchPushRetry().catch((e: unknown) => setError(errMsg(e)))
  }
  return (
    <div data-testid="branch-push-status">
      {onlyProblem ? <h4>推送工作分支</h4> : null}
      {last ? (
        <>
          <div className={failed || skipped > 0 ? 'settings-warn' : 'hint'}>
            最近一次推送（{new Date(last.at).toLocaleString()}）{failed ? '没有全部成功，已合入的结果不受影响。处理好后点「重试」，下次合入时也会补推。' : skipped > 0 ? `：有 ${skipped} 个仓库跳过，没有推送。` : '：'}
          </div>
          <ul className="app-merge-list">
            {last.repos.map((r) => (
              <li key={r.path ?? '.'}>
                <span>{pushRepoName(r)}</span>
                <span className="hint">
                  {PUSH_STATE_LABEL[r.state]}
                  {r.detail ? `：${r.detail}` : r.state === 'held' ? '：要等上面失败的处理好，再一起推' : ''}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {now ? <div className="hint">{now}</div> : null}
      {failed ? (
        <button type="button" className="btn small" disabled={view.running} onClick={retry} data-testid="branch-push-retry">
          重试
        </button>
      ) : null}
      {error ? <div className="form-error">{error}</div> : null}
    </div>
  )
}
