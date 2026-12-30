import { useEffect, useState } from 'react'
import type { AppMergeCurrent, AppMergeView } from '@shared/appMerge'
import { VERIFY_MEMORY, type VerifyView } from '@shared/verify'
import { MEMORY_REF_PREFIX } from './labels'
import { useAppMerge } from '../appMergeStore'
import { errMsg } from '../newProjectLogic'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { AppMergeBar } from './AppMergeBar'
import { CommandLog } from './CommandLog'

function TaskLink({ id }: { id: string }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const title = useStore((s) => s.tasks.find((t) => t.id === id)?.title)
  return (
    <button
      type="button"
      className="link-btn"
      onClick={() => openDetail(id)}
    >
      {id}
      {title ? ` ${title}` : ''}
    </button>
  )
}

/** 主窗口里的「合并」页面（TK-594）。合并结束后停在这里；关掉「app 自动合并」使左栏那一行消失时回主入口。 */
export function AppMergePage(): React.JSX.Element | null {
  const view = useAppMerge((s) => s.view)
  const gone = view !== null && !view.enabled && !view.current && !view.verify?.current
  useEffect(() => {
    // 不用 select()：它会顺带关掉正开着的设置页
    if (gone) useStore.setState({ selected: 'main' })
  }, [gone])
  return view && !gone ? <AppMergeContent view={view} /> : null
}

/** 正在做的一项：任务、步骤、进度和取消。 */
function CurrentCard({ c, act }: { c: AppMergeCurrent; act: (p: Promise<void>) => void }): React.JSX.Element {
  const now = useNow()
  return (
    <div className="app-merge-current" data-testid={`app-merge-current-${c.kind}`}>
      <div>
        {c.kind === 'sync' ? '正在把主线同步到父任务 ' : c.parentId ? '正在把 ' : null}
        {c.taskId ? <TaskLink id={c.taskId} /> : null}
        {c.parentId ? (
          <>
            {' 合入父任务 '}
            <TaskLink id={c.parentId} />
          </>
        ) : null}
      </div>
      <div className="hint" data-testid="app-merge-step">
        {c.step} · 已进行 {Math.max(0, Math.floor((now - c.startedAt) / 60_000))} 分钟
      </div>
      <AppMergeBar current={c} label={c.kind === 'sync' ? '同步进度' : '合并进度'} withText />
      {c.command ? <div className="mono app-merge-command">{c.command}</div> : null}
      {c.kind === 'merge' && c.taskId ? (
        <button type="button" className="btn small" title="任务留在待合并，可以手动重试" onClick={() => act(window.flagship.appMergeCancel(c.taskId ?? ''))} data-testid="app-merge-cancel">
          取消这次合并
        </button>
      ) : null}
    </div>
  )
}

/** 合并前验证：正在验证的、排队的，和验证 agent 的 memory。 */
function VerifyBlock({ v, act }: { v: VerifyView; act: (p: Promise<void>) => void }): React.JSX.Element {
  const now = useNow()
  const openDetail = useStore((s) => s.openDetail)
  const c = v.current
  return (
    <div data-testid="verify-block">
      <h4>合并前验证</h4>
      {c ? (
        <div className="app-merge-current" data-testid="verify-current">
          <div>
            <TaskLink id={c.taskId} />
          </div>
          <div className="hint" data-testid="verify-step">
            {c.step} · 已进行 {Math.max(0, Math.floor((now - c.startedAt) / 60_000))} 分钟{c.tests ? ` · 选了 ${c.tests.length} 个测试文件` : ''}
          </div>
          <AppMergeBar current={c} label="验证进度" />
          {c.command ? <div className="mono app-merge-command">{c.command}</div> : null}
          <button type="button" className="btn small" title="任务留在待合并，可以手动重试" onClick={() => act(window.flagship.appMergeCancel(c.taskId))} data-testid="verify-cancel">
            取消这次验证
          </button>
        </div>
      ) : (
        <p className="hint">{v.waiting ?? '现在没有在验证。'}</p>
      )}
      {v.queue.length > 0 ? (
        <ul className="app-merge-list" aria-label="等待验证">
          {v.queue.map((id) => (
            <li key={id}>
              <TaskLink id={id} />
              <span className="hint">等待验证</span>
            </li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="link-btn" onClick={() => openDetail(`${MEMORY_REF_PREFIX}${VERIFY_MEMORY}`)} data-testid="verify-memory">
        查看和修改验证 agent 的 memory
      </button>
      <CommandLog load={window.flagship.verifyLog} running={c !== undefined} step={`${c?.taskId}:${c?.step}`} testId="verify-log" />
    </div>
  )
}

function AppMergeContent({ view }: { view: AppMergeView }): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const c = view.current

  const act = (p: Promise<void>): void => {
    setError(null)
    p.catch((e: unknown) => setError(errMsg(e)))
  }

  return (
    <section className="app-merge-page" aria-label="合并" data-testid="app-merge-page">
      <h3>合并</h3>
      {view.verify ? <VerifyBlock v={view.verify} act={act} /> : null}
      {view.verify ? <h4>合入</h4> : null}
      {c ? (
        <CurrentCard c={c} act={act} />
      ) : (
        <p className="hint">{view.waiting ?? '现在没有在合并。'}</p>
      )}
      {view.held.length > 0 ? (
        <>
          <h4>已停下</h4>
          <ul className="app-merge-list">
            {view.held.map((h) => (
              <li key={h.taskId} data-testid={`app-merge-held-${h.taskId}`}>
                <TaskLink id={h.taskId} />
                <span className="hint">{h.reason}</span>
                <button type="button" className="btn small" onClick={() => act(window.flagship.appMergeRetry(h.taskId))}>
                  重试
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {view.queue.length > 0 ? (
        <>
          <h4>排队中</h4>
          <ul className="app-merge-list">
            {view.queue.map((id) => (
              <li key={id}>
                <TaskLink id={id} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <CommandLog load={window.flagship.appMergeLog} running={c !== undefined} step={`${c?.kind}:${c?.taskId}:${c?.step}`} testId="app-merge-log" />
      {error ? <div className="form-error">{error}</div> : null}
    </section>
  )
}
