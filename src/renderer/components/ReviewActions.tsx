import { useState } from 'react'
import { REVIEW_ACTIONS, type ReviewAction, type ReviewView } from '@shared/review/types'
import { checksBlockMerge } from '@shared/review/quickChange'
import { errMsg } from '../newProjectLogic'
import { mergeWarning } from '../reviewLogic'
import { useStore } from '../store'

const LABEL: Record<ReviewAction, string> = { merge: '合入', convert: '转为任务', abandon: '放弃', undo: '撤销' }
const CONFIRM: Record<Exclude<ReviewAction, 'merge'>, string> = { convert: '改动会留在分支上，由任务接着做。转为任务吗？', abandon: '审查会关闭，改动不合入。确定放弃吗？', undo: 'Architect 会做一个反向改动，再请你审查一次。确定撤销吗？' }

/** 审查底部的「合入 / 转为任务 / 放弃」，合入后是「撤销」：现在不能用的动作不可点；合入前有没处理完的意见先提醒，由用户决定。 */
export function ReviewActions({ view, pending }: { view: ReviewView; pending: number }): React.JSX.Element {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [asking, setAsking] = useState<{ action: ReviewAction; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const latest = view.versions[view.versions.length - 1]?.n
  const old = view.version !== latest
  const ended = view.outcome?.kind === 'merged'
  const last = view.versions[view.versions.length - 1]
  const blocked = view.approval ? '已经同意合入，正在处理' : last && checksBlockMerge(last.checks, last.files)
  const run = async (action: ReviewAction): Promise<void> => {
    setAsking(null)
    setBusy(true)
    setResult(null)
    try {
      setResult({ ok: true, text: await window.flagship.reviewAction(view.id, action, view.version) })
      await refreshBoard()
    } catch (e) {
      setResult({ ok: false, text: `${LABEL[action]}失败：${errMsg(e)}` })
    } finally {
      setBusy(false)
    }
  }
  const click = (action: ReviewAction): void => {
    const text = action === 'merge' ? mergeWarning(pending, view.threads.filter((t) => !t.resolved).length) : CONFIRM[action]
    if (text === undefined) void run(action)
    else setAsking({ action, text })
  }
  if (asking)
    return (
      <span className="review-actions" data-testid="review-confirm">
        <span>{asking.text}</span>
        <button type="button" className="btn small primary" onClick={() => void run(asking.action)}>
          {asking.action === 'merge' ? '仍然合入' : LABEL[asking.action]}
        </button>
        <button type="button" className="btn small" onClick={() => setAsking(null)}>
          返回
        </button>
      </span>
    )
  return (
    <span className="review-actions">
      {result ? <span className={result.ok ? 'hint' : 'composer-error'}>{result.text}</span> : null}
      {REVIEW_ACTIONS.filter((a) => (a === 'undo') === ended).map((a) => {
        const wired = view.actions.includes(a) && !(a === 'merge' && blocked !== undefined)
        return (
          <button key={a} type="button" className="btn small" data-testid={`review-action-${a}`} disabled={!wired || busy || old} title={!wired ? (a === 'merge' && blocked !== undefined ? blocked : a === 'undo' ? '已经在撤销了' : '现在不能用') : old ? '正在看旧版，切到最新版再操作' : undefined} onClick={() => click(a)}>
            {LABEL[a]}
          </button>
        )
      })}
    </span>
  )
}
