import { useState } from 'react'
import type { Task } from '@shared/types'
import { queueTextOf, WAITING_LABEL, type WaitItem } from '@shared/taskWait'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { rowWait } from '../taskRowLogic'
import { useNow } from '../useNow'
import { useWaitOf } from '../useWait'

const texts = (items: readonly WaitItem[]): string => items.map((i) => i.text).join('；')

/**
 * 任务详情顶部：在等什么（全部列出）和「现在就做」（D-150）；没有在等条件的待派单任务显示在排什么队。
 * 能不能跳过由主进程按最新状态重新核对，这里显示的只用来提前说明。
 */
export function TaskWaitCard({ t }: { t: Task }): React.JSX.Element | null {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const openDetail = useStore((s) => s.openDetail)
  const dispatch = useStore((s) => (s.currentSlug === null ? undefined : s.dispatchWaits[s.currentSlug]?.[t.id]))
  const full = useWaitOf(useNow(15_000))(t)
  const [ask, setAsk] = useState<WaitItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const wait = rowWait(t, full)

  if (!wait) {
    const queue = full ? undefined : queueTextOf(t, dispatch)
    return queue === undefined ? null : (
      <div className="task-summary-line" data-testid="task-queue">
        <span className="field-label">排队</span>
        <span>{queue}</span>
      </div>
    )
  }

  const start = (seen: readonly WaitItem[]): void => {
    setError(null)
    setBusy(true)
    window.flagship
      .startTaskNow(t.id, seen.map((i) => i.key))
      .then((r) => {
        setAsk(r.status === 'confirm' ? r.items : null)
        if (r.status === 'blocked') setError(`现在还不能开始：${texts(r.items)}`)
        return refreshBoard()
      })
      .catch((e: unknown) => setError(errMsg(e)))
      .finally(() => setBusy(false))
  }

  return (
    <div className={`task-wait${wait.needsUser ? ' needs-user' : ''}`} data-testid="task-wait-card">
      <div className="field-label">{WAITING_LABEL}</div>
      <ul>
        {wait.items.map(({ ref, ...i }) => (
          <li key={i.key} className={i.needsUser ? 'needs-user' : undefined} data-testid="wait-item">
            {i.text}
            {i.note ? `（${i.note}）` : ''}
            {ref ? (
              <button type="button" className="link-btn" onClick={() => openDetail(ref)} data-testid={`wait-open-${ref}`}>
                打开 {ref}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {wait.note ? (
        <div className="hint" data-testid="wait-note">
          说明：{wait.note}
        </div>
      ) : null}
      {ask ? (
        <div className="task-wait-confirm" data-testid="start-now-confirm">
          <div>还没满足：{texts(ask)}。仍要现在开始吗？</div>
          <div className="row actions">
            <button type="button" className="btn small primary" disabled={busy} onClick={() => start(ask)} data-testid="start-now-ok">
              仍然开始
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setAsk(null)}>
              取消
            </button>
          </div>
        </div>
      ) : wait.startNow === 'none' ? null : (
        <div className="row actions">
          <button type="button" className="btn small" disabled={busy || wait.startNow === 'blocked'} onClick={() => start([])} title="跳过这些等待，马上进入派单；仍要有空闲的 worker 才会开工" data-testid="start-now">
            现在就做
          </button>
          {wait.startNow === 'blocked' ? (
            <span className="hint" data-testid="start-now-blocked">
              不能跳过：{texts(wait.blockers)}
            </span>
          ) : null}
        </div>
      )}
      {error ? <div className="composer-error">{error}</div> : null}
    </div>
  )
}
