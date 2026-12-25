import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { appMergeLine, type AppMergeLog, type AppMergeView } from '@shared/appMerge'
import { useAppMerge } from '../appMergeStore'
import { errMsg } from '../newProjectLogic'
import { useStore } from '../store'
import { useNow } from '../useNow'

const LOG_REFRESH_MS = 2000

/** 左栏「合并」一行（TK-557）：当前任务、步骤、后面还有几个；点开看命令输出。没打开「app 自动合并」时不显示。 */
export function AppMergeRow({ slug }: { slug: string }): React.JSX.Element | null {
  const view = useAppMerge((s) => s.view)
  const open = useAppMerge((s) => s.open)
  const setOpen = useAppMerge((s) => s.setOpen)
  const watch = useAppMerge((s) => s.watch)
  useEffect(() => watch(), [slug, watch])
  if (!view || (!view.enabled && !view.current)) return null
  const line = appMergeLine(view)
  return (
    <>
      <div className="row app-merge-row" onClick={() => setOpen(true)} title={line} data-testid="app-merge-row">
        <span className={`dot dot-${view.current ? 'busy' : view.held.length > 0 ? 'waiting' : 'idle'}`} />
        <div className="row-body">
          <div className="row-title">合并</div>
          <div className="row-sub" data-testid="app-merge-line">
            {line}
          </div>
        </div>
      </div>
      {open ? createPortal(<AppMergeDialog view={view} onClose={() => setOpen(false)} />, document.body) : null}
    </>
  )
}

function TaskLink({ id, onOpen }: { id: string; onOpen(): void }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const title = useStore((s) => s.tasks.find((t) => t.id === id)?.title)
  return (
    <button
      type="button"
      className="link-btn"
      onClick={() => {
        onOpen()
        openDetail(id)
      }}
    >
      {id}
      {title ? ` ${title}` : ''}
    </button>
  )
}

function AppMergeDialog({ view, onClose }: { view: AppMergeView; onClose(): void }): React.JSX.Element {
  const now = useNow()
  const [log, setLog] = useState<AppMergeLog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pre = useRef<HTMLPreElement>(null)
  /** 停在末尾时跟随新输出；往上翻看时不动 */
  const follow = useRef(true)
  const c = view.current
  const running = c !== undefined

  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.flagship.appMergeLog().then((l) => alive && setLog(l)).catch((e: unknown) => alive && setError(errMsg(e)))
    }
    load()
    const timer = running ? setInterval(load, LOG_REFRESH_MS) : undefined
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [running, c?.taskId, c?.step])

  useEffect(() => {
    if (pre.current && follow.current) pre.current.scrollTop = pre.current.scrollHeight
  }, [log])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const act = (p: Promise<void>): void => {
    setError(null)
    p.catch((e: unknown) => setError(errMsg(e)))
  }

  return (
    <div className="modal-backdrop" role="presentation" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal app-merge-dialog" role="dialog" aria-label="合并" data-testid="app-merge-dialog">
        <h3>合并</h3>
        {c ? (
          <div className="app-merge-current">
            <div>
              {c.kind === 'stress' ? '压力段：' : null}
              {(c.taskIds ?? (c.taskId ? [c.taskId] : [])).map((id) => (
                <TaskLink key={id} id={id} onOpen={onClose} />
              ))}
            </div>
            <div className="hint" data-testid="app-merge-step">
              {c.step} · 已进行 {Math.max(0, Math.floor((now - c.startedAt) / 60_000))} 分钟
            </div>
            {c.command ? <div className="mono app-merge-command">{c.command}</div> : null}
            {c.kind === 'merge' && c.taskId ? (
              <button type="button" className="btn small" title="任务留在待合并，可以手动重试" onClick={() => act(window.flagship.appMergeCancel(c.taskId ?? ''))} data-testid="app-merge-cancel">
                取消这次合并
              </button>
            ) : null}
          </div>
        ) : (
          <p className="hint">{view.waiting ?? '现在没有在合并。'}</p>
        )}
        {view.held.length > 0 ? (
          <>
            <h4>已停下</h4>
            <ul className="app-merge-list">
              {view.held.map((h) => (
                <li key={h.taskId} data-testid={`app-merge-held-${h.taskId}`}>
                  <TaskLink id={h.taskId} onOpen={onClose} />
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
                  <TaskLink id={id} onOpen={onClose} />
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {log ? (
          <>
            <h4>{c ? '命令输出' : `最近一次的命令输出（${log.title}）`}</h4>
            <pre
              ref={pre}
              className="app-merge-log mono"
              data-testid="app-merge-log"
              onScroll={(e) => {
                const el = e.currentTarget
                follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
              }}
            >
              {log.truncated ? '（前面的输出已省略）\n' : ''}
              {log.text || '（还没有输出）'}
            </pre>
          </>
        ) : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className="btn primary" onClick={onClose} data-testid="app-merge-close">
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
