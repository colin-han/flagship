import { isConditionId } from '@shared/conditionResources'
import { conditionText } from '../mutexLogic'
import { useResources } from '../resourceStore'
import { useState } from 'react'
import type { Task } from '@shared/types'
import { waitingFor, waitingStatus } from '@flagship/board-core'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { canBlock, parseDiscussionIds } from '../blockLogic'
import { isMutexId } from '@shared/mutexResources'

/**
 * 任务详情顶部的挂起说明与按钮（TK-159）：挂起中显示"等什么"与「解除挂起」；
 * todo / 进行中 / 被打回的任务显示「挂起…」，填原因、可选关联讨论号。后端写进展与事件。
 */
export function TaskBlockEditor({ t }: { t: Task }): React.JSX.Element | null {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const openDetail = useStore((s) => s.openDetail)
  const allTasks = useStore((s) => s.tasks)
  const allDiscussions = useStore((s) => s.discussions)
  const conditions = useResources((st) => st.snapshot?.conditions)
  const [editing, setEditing] = useState(false)
  const [reason, setReason] = useState('')
  const [discussions, setDiscussions] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = (waitFor: { discussions?: string[]; reason?: string } | null): void => {
    setError(null)
    setBusy(true)
    window.flagship
      .setTaskBlocked(t.id, waitFor)
      .then(() => {
        setEditing(false)
        setReason('')
        setDiscussions('')
        return refreshBoard()
      })
      .catch((e: unknown) => setError(errMsg(e)))
      .finally(() => setBusy(false))
  }

  if (t.status === 'blocked') {
    const w = waitingFor(t)
    const st = waitingStatus(t, allTasks, allDiscussions)
    // 带原因的挂起（D-83 q3）条件满足也不自动解除，需手动解除
    const auto = (w.tasks.length > 0 || w.discussions.length > 0) && !w.reason && w.resources.length === 0
    return (
      <div className="task-block" data-testid="task-block">
        <div className="field-label">挂起</div>
        <div>
          {w.tasks.map((id) => {
            const done = st.doneTasks.includes(id)
            return (
              <div key={id} className={done ? 'wait-item wait-done' : 'wait-item'} data-testid={done ? 'wait-done' : 'wait-pending'}>
                {done ? '✓' : '⏳'} 前置任务{' '}
                <a href="#" className="mono" onClick={(e) => { e.preventDefault(); openDetail(id) }}>{id}</a>
                {done ? '（已满足）' : ''}
              </div>
            )
          })}
          {w.discussions.map((d) => {
            const done = st.doneDiscussions.includes(d)
            return (
              <div key={d} className={done ? 'wait-item wait-done' : 'wait-item'} data-testid={done ? 'wait-done' : 'wait-pending'}>
                {done ? '✓' : '⏳'} 讨论 <span className="mono">{d}</span>{done ? '（已定论）' : allDiscussions.find((x) => x.id === d)?.status === 'closed' ? '（已关闭，等待 architect 决定）' : ' 等待定论'}
              </div>
            )
          })}
          {w.resources.map((r) => (
            <div key={r} className="wait-item" data-testid="wait-pending">
              {isConditionId(r) ? (
                <>⏳ 条件资源 <span className="mono">{r}</span>（{conditionText(conditions, r)}；恢复后自动解除）</>
              ) : isMutexId(r) ? (
                <>⏳ 互斥资源 <span className="mono">{r}</span>（拿到后自动解除）</>
              ) : (
                <>⏳ 独占申请 <span className="mono">{r}</span>（授锁时自动解除）</>
              )}
            </div>
          ))}
          {w.reason ? <div>原因：{w.reason}</div> : null}
        </div>
        <div className="hint">{auto ? '全部条件满足后会自动解除挂起并回到待认领。' : '带原因的挂起不会自动解除（条件满足后也需手动解除）。'}</div>
        <div className="row actions">
          <button type="button" className="btn small" disabled={busy} onClick={() => run(null)} data-testid="unblock">
            解除挂起
          </button>
        </div>
        {error ? <div className="composer-error">{error}</div> : null}
      </div>
    )
  }
  if (!canBlock(t)) return null
  return (
    <div className="task-block" data-testid="task-block">
      {editing ? (
        <>
          <label className="timing-row">
            <span>原因</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="等什么（如：等用户拍板登录方案）" data-testid="block-reason" />
          </label>
          <label className="timing-row">
            <span>关联讨论</span>
            <input value={discussions} onChange={(e) => setDiscussions(e.target.value)} placeholder="可选，如 D-12, D-15：全部定论后自动解除" data-testid="block-discussions" />
          </label>
          <div className="row actions">
            <button
              type="button"
              className="btn small"
              disabled={busy || (reason.trim() === '' && parseDiscussionIds(discussions).length === 0)}
              onClick={() => run({ ...(parseDiscussionIds(discussions).length > 0 ? { discussions: parseDiscussionIds(discussions) } : {}), ...(reason.trim() ? { reason: reason.trim() } : {}) })}
              data-testid="block-submit"
            >
              挂起
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </>
      ) : (
        <div className="row actions">
          <button type="button" className="btn small" onClick={() => setEditing(true)} data-testid="block-open">
            挂起…
          </button>
        </div>
      )}
      {error ? <div className="composer-error">{error}</div> : null}
    </div>
  )
}
