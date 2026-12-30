import { useState } from 'react'
import type { Task } from '@shared/types'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { canBlock, parseDiscussionIds } from '../blockLogic'

/** 任务详情「调整」里的「先等着…」（TK-159）：写明等什么、可选关联讨论号；后端写进展与事件。已经在等的由顶部的等待说明显示。 */
export function TaskBlockEditor({ t }: { t: Task }): React.JSX.Element | null {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [editing, setEditing] = useState(false)
  const [reason, setReason] = useState('')
  const [discussions, setDiscussions] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = (waitFor: { discussions?: string[]; reason?: string }): void => {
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
            <input value={discussions} onChange={(e) => setDiscussions(e.target.value)} placeholder="可选，如 D-12, D-15：全部定论后自动继续" data-testid="block-discussions" />
          </label>
          <div className="row actions">
            <button
              type="button"
              className="btn small"
              disabled={busy || (reason.trim() === '' && parseDiscussionIds(discussions).length === 0)}
              onClick={() => run({ ...(parseDiscussionIds(discussions).length > 0 ? { discussions: parseDiscussionIds(discussions) } : {}), ...(reason.trim() ? { reason: reason.trim() } : {}) })}
              data-testid="block-submit"
            >
              开始等待
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </>
      ) : (
        <div className="row actions">
          <button type="button" className="btn small" onClick={() => setEditing(true)} data-testid="block-open">
            先等着…
          </button>
        </div>
      )}
      {error ? <div className="composer-error">{error}</div> : null}
    </div>
  )
}
