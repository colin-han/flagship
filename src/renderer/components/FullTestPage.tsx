import { useEffect, useState } from 'react'
import { fullTestPassed, openTestFixes, reasonsText, releaseHint, resultText, type FullTestResult, type FullTestView } from '@shared/fullTest'
import { useFullTest } from '../fullTestStore'
import { errMsg } from '../newProjectLogic'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { AppMergeBar } from './AppMergeBar'
import { CommandLog } from './CommandLog'

/** 主窗口里的「全量测试」页面。去掉全量测试命令使左栏那一行消失时回主入口。 */
export function FullTestPage(): React.JSX.Element | null {
  const view = useFullTest((s) => s.view)
  const gone = view !== null && !view.configured && !view.current
  useEffect(() => {
    if (gone) useStore.setState({ selected: 'main' })
  }, [gone])
  return view && !gone ? <Content view={view} /> : null
}

function Names({ title, names }: { title: string; names: readonly string[] }): React.JSX.Element | null {
  if (names.length === 0) return null
  return (
    <>
      <div>{title}</div>
      <ul className="full-test-names mono">
        {names.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </>
  )
}

function LastResult({ r }: { r: FullTestResult }): React.JSX.Element {
  return (
    <>
      <h4>上次结果</h4>
      <div className={`full-test-result${fullTestPassed(r) ? '' : ' failed'}`} data-testid="full-test-last">
        #{r.n} {resultText(r)}
      </div>
      <div className="hint">
        {reasonsText(r.reasons)} · {new Date(r.at).toLocaleString('zh-CN', { hour12: false })} · 用时 {r.minutes} 分钟 · 提交 <span className="mono">{r.commit.slice(0, 7)}</span>
      </div>
      <Names title="稳定失败" names={r.stable} />
      <Names title="偶发失败（重跑后通过）" names={r.flaky} />
    </>
  )
}

function Content({ view }: { view: FullTestView }): React.JSX.Element {
  const now = useNow()
  const tasks = useStore((s) => s.tasks)
  const openDetail = useStore((s) => s.openDetail)
  const [error, setError] = useState<string | null>(null)
  const c = view.current
  const fixes = [...openTestFixes(tasks, 'stable'), ...openTestFixes(tasks, 'flaky')]
  const act = (p: Promise<void>): void => {
    setError(null)
    p.catch((e: unknown) => setError(errMsg(e)))
  }
  return (
    <section className="app-merge-page" aria-label="全量测试" data-testid="full-test-page">
      <h3>全量测试</h3>
      {c ? (
        <div className="app-merge-current" data-testid="full-test-current">
          <div>
            #{c.n}（{reasonsText(c.reasons)}）· 提交 <span className="mono">{c.commit.slice(0, 7)}</span>
          </div>
          <div className="hint" data-testid="full-test-step">
            {c.step} · 已进行 {Math.max(0, Math.floor((now - c.startedAt) / 60_000))} 分钟
          </div>
          <AppMergeBar current={c} label="全量测试进度" withText />
          {c.command ? <div className="mono app-merge-command">{c.command}</div> : null}
        </div>
      ) : (
        <p className="hint">
          {view.waiting ?? (view.last ? `${releaseHint(view)}。` : '还没有跑过。')}
          {view.followUp !== undefined ? `正在${view.followUp}。` : ''}
          {view.nightlyAt !== undefined ? `每晚 ${view.nightlyAt} 自动运行。` : '每晚自动运行没有打开，可以在项目设置的「合并检查」里打开。'}
        </p>
      )}
      <div className="full-test-actions">
        {c ? null : (
          <button type="button" className="btn small" onClick={() => act(window.flagship.fullTestStart())} data-testid="full-test-start">
            开始全量测试
          </button>
        )}
        {c || view.waiting !== undefined ? (
          <button type="button" className="btn small" onClick={() => act(window.flagship.fullTestCancel())} data-testid="full-test-cancel">
            取消
          </button>
        ) : null}
      </div>
      {view.last ? <LastResult r={view.last} /> : null}
      {fixes.length > 0 ? (
        <>
          <h4>还没做完的修复任务</h4>
          <ul className="app-merge-list">
            {fixes.map((t) => (
              <li key={t.id}>
                <button type="button" className="link-btn" onClick={() => openDetail(t.id)}>
                  {t.id} {t.title}
                </button>
                {t.testFix?.environment ? <span className="hint">环境问题，不影响发布</span> : t.testFix?.kind === 'stable' && t.testFix.passed === undefined ? <span className="hint">修好前不能发布</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <CommandLog load={window.flagship.fullTestLog} running={c !== undefined} step={`${c?.n}:${c?.step}`} testId="full-test-log" />
      {error ? <div className="form-error">{error}</div> : null}
    </section>
  )
}
