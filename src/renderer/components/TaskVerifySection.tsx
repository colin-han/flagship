import { useEffect, useState } from 'react'
import { verifyMinutes, verifyResultText, type TaskVerifyView, type VerifyPick } from '@shared/verify'
import { useAppMerge } from '../appMergeStore'
import { TaskFold } from './TaskFold'

/** 按理由归在一起：同一条理由常常对应好几个文件。 */
function Picks({ tests }: { tests: readonly VerifyPick[] }): React.JSX.Element {
  const byReason = new Map<string, VerifyPick[]>()
  for (const t of tests) byReason.set(t.reason, [...(byReason.get(t.reason) ?? []), t])
  return (
    <ul className="verify-picks" data-testid="verify-picks">
      {[...byReason].map(([reason, list]) => (
        <li key={reason}>
          <div>
            {reason || '（没写理由）'}
            {list[0]?.auto ? <span className="hint">（app 补上的）</span> : null}
          </div>
          <div className="mono hint">{list.map((t) => t.file).join('\n')}</div>
        </li>
      ))}
    </ul>
  )
}

function Lines({ title, items }: { title: string; items: readonly string[] }): React.JSX.Element | null {
  if (items.length === 0) return null
  return (
    <>
      <div>{title}</div>
      <ul className="verify-picks mono">
        {items.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </>
  )
}

/** 任务详情里的合并前验证：正在做的、选了哪些测试和理由、上次的结果。没有验证过的不显示。 */
export function TaskVerifySection({ taskId, version }: { taskId: string; version: string }): React.JSX.Element | null {
  const live = useAppMerge((s) => s.view?.verify)
  const [v, setV] = useState<TaskVerifyView | null>(null)
  const mine = live?.current?.taskId === taskId ? live.current : undefined
  const queued = live?.queue.includes(taskId) === true
  const running = mine !== undefined
  useEffect(() => {
    let alive = true
    window.flagship
      .taskVerify(taskId)
      .then((r) => alive && setV(r))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [taskId, version, running])
  const last = v?.last
  if (!mine && !queued && !last) return null
  const summary = mine ? mine.step : queued ? '等待验证' : last ? verifyResultText(last) : ''
  const tests = mine ? mine.tests : last?.tests
  return (
    <TaskFold title="合并前验证" summary={<span data-testid="task-verify-summary">{summary}</span>} testId="task-verify">
      <div className="verify-detail">
        {!mine && last ? (
          <div className="hint">
            {new Date(last.at).toLocaleString('zh-CN', { hour12: false })} · 用时 {verifyMinutes(last)} 分钟 · 改动 {last.changed} 个文件
          </div>
        ) : null}
        {!mine && last ? <Lines title="失败" items={last.stable} /> : null}
        {!mine && last ? <Lines title="偶发失败（重跑后通过）" items={last.flaky} /> : null}
        {tests && tests.length > 0 ? (
          <>
            <div>选了 {tests.length} 个测试文件</div>
            <Picks tests={tests} />
          </>
        ) : mine ? (
          <div className="hint">还没选好测试</div>
        ) : null}
        {!mine && last && last.skipped.length > 0 ? (
          <>
            <div>参考里没有采用的</div>
            <Picks tests={last.skipped.map((s) => ({ file: s.files.join('\n'), reason: s.reason }))} />
          </>
        ) : null}
      </div>
    </TaskFold>
  )
}
