import { useState } from 'react'
import { availabilityOf, LOCAL_COMPUTE, type ExclusiveDecision } from '@shared/resources'
import { errMsg } from '../newProjectLogic'
import { confirmCardView, confirmLead, DECISION_LABEL, windowText } from '../resourceLogic'
import { useResources } from '../resourceStore'
import { useStore } from '../store'

/**
 * 独占申请确认卡（TK-493）：app 级模态，多批申请依次弹出（所有窗口同步，任一窗口处理后其余窗口随推送消失）。
 * 展示申请项目、任务列表（按顺序）、理由，以及会受影响的项目和执行中的任务数；三个按钮：允许 / 拒绝 / 允许但从明晚开始。
 * 批准每次都要用户确认，不受「免确认」授权影响。
 */
export function ResourceConfirmDialog(): React.JSX.Element | null {
  const card = useResources((s) => s.pending[0])
  const dropPending = useResources((s) => s.dropPending)
  const projects = useStore((s) => s.projects)
  const def = useResources((s) => s.snapshot?.resources.find((d) => d.id === LOCAL_COMPUTE))
  const [busy, setBusy] = useState<ExclusiveDecision | null>(null)
  const [error, setError] = useState<string | null>(null)
  const view = card ? confirmCardView(card) : null
  if (!card || !view) return null
  const nameOf = (slug: string): string => projects.find((p) => p.slug === slug)?.name ?? slug

  const decide = async (d: ExclusiveDecision): Promise<void> => {
    setBusy(d)
    setError(null)
    try {
      await window.flagship.resourceDecide(view.batch, d)
      dropPending(view.batch)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="modal resource-confirm" role="alertdialog" aria-labelledby="resource-confirm-title" data-testid="resource-confirm" data-batch={view.batch}>
        <h3 id="resource-confirm-title">{nameOf(view.project)} 申请独占本机计算资源</h3>
        <p className="resource-confirm-lead" data-testid="resource-confirm-lead">
          {confirmLead(def ? availabilityOf(def) : 'window', def ? def.exclusiveWindows.map(windowText).join('、') : '每天晚上到次日早上')}
        </p>
        <dl className="resource-confirm-fields">
          <dt>申请项目</dt>
          <dd data-testid="resource-confirm-project">{nameOf(view.project)}</dd>
          <dt>任务（按顺序）</dt>
          <dd>
            <ol className="resource-confirm-tasks" data-testid="resource-confirm-tasks">
              {view.tasks.map((t) => (
                <li key={t} className="mono">
                  {t}
                </li>
              ))}
            </ol>
          </dd>
          <dt>理由</dt>
          <dd data-testid="resource-confirm-reason">{view.reason || '（未填写）'}</dd>
          <dt>受影响</dt>
          <dd data-testid="resource-confirm-impact">
            {view.affected.length === 0 ? (
              '目前没有正在执行的任务会被挂起'
            ) : (
              <>
                批准后轮到它执行时，会挂起 <strong>{view.runningTotal}</strong> 个正在执行的任务：
                <ul className="resource-confirm-affected">
                  {view.affected.map((a) => (
                    <li key={a.project}>
                      {nameOf(a.project)}：{a.running} 个
                    </li>
                  ))}
                </ul>
              </>
            )}
          </dd>
        </dl>
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <button type="button" className="btn" disabled={busy !== null} onClick={() => void decide('reject')} data-testid="resource-reject">
            {DECISION_LABEL.reject}
          </button>
          <button type="button" className="btn" disabled={busy !== null} onClick={() => void decide('approveFromNextNight')} data-testid="resource-approve-next">
            {DECISION_LABEL.approveFromNextNight}
          </button>
          <button type="button" className="btn primary" disabled={busy !== null} onClick={() => void decide('approve')} data-testid="resource-approve">
            {DECISION_LABEL.approve}
          </button>
        </div>
      </div>
    </div>
  )
}
