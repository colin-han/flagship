import { useEffect, useRef, useState } from 'react'
import type { AppMergeCurrent, AppMergeLog, AppMergeView } from '@shared/appMerge'
import { useAppMerge } from '../appMergeStore'
import { errMsg } from '../newProjectLogic'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { AppMergeBar } from './AppMergeBar'

const LOG_REFRESH_MS = 2000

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
  const gone = view !== null && !view.enabled && !view.current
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
        {c.kind === 'stress' ? '压力段：' : c.kind === 'sync' ? '正在把主线同步到父任务 ' : c.parentId ? '正在把 ' : null}
        {(c.taskIds ?? (c.taskId ? [c.taskId] : [])).map((id) => (
          <TaskLink key={id} id={id} />
        ))}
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
      <AppMergeBar current={c} withText />
      {c.command ? <div className="mono app-merge-command">{c.command}</div> : null}
      {c.kind === 'merge' && c.taskId ? (
        <button type="button" className="btn small" title="任务留在待合并，可以手动重试" onClick={() => act(window.flagship.appMergeCancel(c.taskId ?? ''))} data-testid="app-merge-cancel">
          取消这次合并
        </button>
      ) : null}
    </div>
  )
}

/** 命令输出；stress：两边同时在跑时压力段的那一份。 */
function LogView({ current, stress }: { current: AppMergeCurrent | undefined; stress?: boolean }): React.JSX.Element | null {
  const [log, setLog] = useState<AppMergeLog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pre = useRef<HTMLPreElement>(null)
  /** 停在末尾时跟随新输出；往上翻看时不动 */
  const follow = useRef(true)
  const running = current !== undefined

  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.flagship.appMergeLog(stress).then((l) => alive && setLog(l)).catch((e: unknown) => alive && setError(errMsg(e)))
    }
    load()
    const timer = running ? setInterval(load, LOG_REFRESH_MS) : undefined
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [running, stress, current?.kind, current?.taskId, current?.step])

  useEffect(() => {
    if (pre.current && follow.current) pre.current.scrollTop = pre.current.scrollHeight
  }, [log])

  if (error) return <div className="form-error">{error}</div>
  if (!log) return null
  return (
    <>
      <h4>{stress ? '压力段的命令输出' : current ? '命令输出' : `最近一次的命令输出（${log.title}）`}</h4>
      <pre
        ref={pre}
        className="app-merge-log mono"
        data-testid={stress ? 'app-merge-stress-log' : 'app-merge-log'}
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
        }}
      >
        {log.truncated ? '（前面的输出已省略）\n' : ''}
        {log.text || '（还没有输出）'}
      </pre>
    </>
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
      {c ? (
        <>
          <CurrentCard c={c} act={act} />
          {view.stress ? <CurrentCard c={view.stress} act={act} /> : null}
        </>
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
      <LogView current={c} />
      {view.stress ? <LogView current={view.stress} stress /> : null}
      {error ? <div className="form-error">{error}</div> : null}
    </section>
  )
}
