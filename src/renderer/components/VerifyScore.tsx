import { useCallback, useEffect, useState } from 'react'
import { scoreHint, type MemoryChange, type VerifyMiss, type VerifyScoreView } from '@shared/verifyReview'
import { useAppMerge } from '../appMergeStore'
import { useFullTest } from '../fullTestStore'
import { TaskLink } from './TaskLink'

const minutes = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`)
const when = (iso: string): string => new Date(iso).toLocaleString('zh-CN', { hour12: false })

function Miss({ m, change }: { m: VerifyMiss; change: MemoryChange | undefined }): React.JSX.Element {
  const result = !m.review ? '还没分析' : change ? (change.revertedAt !== undefined ? '改过 memory，已退回' : '已改进 memory') : '没有改 memory'
  return (
    <li>
      <details data-testid={`verify-miss-${m.id}`}>
        <summary>
          {m.taskId} 漏选了 {m.files.join('、')}
          <span className="hint"> · {result}</span>
        </summary>
        <div className="verify-detail">
          <div>
            引起的任务：
            <TaskLink id={m.taskId} />
          </div>
          <div>
            修复任务：
            <TaskLink id={m.fixId} />
          </div>
          <div className="hint">{when(m.at)} 查明</div>
          <ul className="verify-picks mono">
            {m.tests.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
          {m.review?.why ? <div>为什么没选到：{m.review.why}</div> : null}
          {m.review?.note ? <div>没有修改 memory：{m.review.note}</div> : null}
        </div>
      </details>
    </li>
  )
}

function Change({ c, revert }: { c: MemoryChange; revert: (id: number) => void }): React.JSX.Element {
  return (
    <li data-testid={`verify-change-${c.id}`}>
      <div className="hint">
        {when(c.at)} · 依据 {c.taskId} 的漏选 · 回放了 {c.replayed} 个历史问题
        {c.unreplayed !== undefined ? `，还有 ${c.unreplayed} 个没回放` : ''}
      </div>
      {c.add.map((r) => (
        <div key={r}>新增：{r}</div>
      ))}
      {c.remove.map((r) => (
        <div key={r}>去掉：{r}</div>
      ))}
      {c.revertedAt !== undefined ? (
        <span className="hint">已退回</span>
      ) : (
        <button type="button" className="btn small" title="去掉这次加的、放回这次去掉的，你改过的内容不动" onClick={() => revert(c.id)}>
          退回
        </button>
      )}
    </li>
  )
}

/** 验证 agent 最近 30 天的考核：得分、检出率、漏选，和按漏选做的 memory 修改。 */
export function VerifyScore({ act }: { act: (p: Promise<void>) => Promise<void> }): React.JSX.Element | null {
  const [v, setV] = useState<VerifyScoreView | null>(null)
  // 验证、全量测试或归因有了变化就重新取
  const verifying = useAppMerge((s) => s.view?.verify?.current?.taskId)
  const full = useFullTest((s) => s.view)
  const load = useCallback((): Promise<void> => window.flagship.verifyScore().then(setV, () => undefined), [])
  useEffect(() => void load(), [load, verifying, full])
  if (!v) return null
  const hint = scoreHint(v)
  const items: Array<[string, string]> = [
    ['得分', v.score === undefined ? '—' : String(v.score)],
    ['检出率', v.detection === undefined ? '—' : `${Math.round(v.detection * 100)}%`],
    ['问题总数', `${v.caught + v.missed}（发现 ${v.caught}，漏选 ${v.missed}）`],
    ['选中测试的用时', `${minutes(v.testMs)}，${v.tasks} 个任务`],
    ['一次全量的用时', v.fullMs === undefined ? '—' : minutes(v.fullMs)]
  ]
  return (
    <div className="verify-score" data-testid="verify-score">
      <h4>最近 {v.days} 天的考核</h4>
      <dl>
        {items.map(([k, text]) => (
          <div key={k}>
            <dt className="hint">{k}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
      {hint !== undefined ? <p className="hint" data-testid="verify-score-hint">{hint}。</p> : null}
      {v.misses.length > 0 ? (
        <>
          <h4>漏选</h4>
          <ul className="verify-list">
            {v.misses.map((m) => (
              <Miss key={m.id} m={m} change={v.changes.find((c) => c.id === m.review?.change)} />
            ))}
          </ul>
        </>
      ) : null}
      {v.changes.length > 0 ? (
        <>
          <h4>对 memory 的修改</h4>
          <ul className="verify-list">
            {v.changes.map((c) => (
              <Change key={c.id} c={c} revert={(id) => void act(window.flagship.verifyMemoryRevert(id)).then(load)} />
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}
