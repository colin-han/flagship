import { useState } from 'react'
import type { Discussion, DiscussionStatus, SessionRuntime, Task } from '@shared/types'
import { useStore } from '../store'
import { isTaskDone } from '../attention'
import { Markdown } from './Markdown'
import { DISCUSSION_STATUS_LABEL, TASK_STATUS_LABEL, WORKER_REF_PREFIX, detailKindOf } from './labels'

const APP_ACTOR = 'flagship-app'
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const person = (name: string): string => (name === APP_ACTOR ? '系统' : name)

function Field({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <span className="field-value">{children}</span>
    </div>
  )
}

function DiscussionDetail({ d }: { d: Discussion }): React.JSX.Element {
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const subscribers = d.subscribers.filter((n) => n !== APP_ACTOR)

  const changeStatus = async (status: DiscussionStatus): Promise<void> => {
    setError(null)
    try {
      await window.flagship.setDiscussionStatus(d.id, status)
      await refreshBoard()
    } catch (e) {
      setError(`修改状态失败：${errMsg(e)}`)
    }
  }

  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (!body || busy) return
    setBusy(true)
    setError(null)
    try {
      await window.flagship.replyDiscussion(d.id, body)
      setDraft('')
      await refreshBoard()
    } catch (e) {
      setError(`回复失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="drawer-meta">
        <Field label="状态">
          <select value={d.status} onChange={(e) => void changeStatus(e.target.value as DiscussionStatus)}>
            {(Object.keys(DISCUSSION_STATUS_LABEL) as DiscussionStatus[]).map((s) => (
              <option key={s} value={s}>
                {DISCUSSION_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="发起">{person(d.createdBy)}</Field>
        {subscribers.length > 0 ? <Field label="参与">{subscribers.join('、')}</Field> : null}
        {d.linkedDocs.length > 0 ? <Field label="关联文档">{d.linkedDocs.join('、')}</Field> : null}
      </div>
      <div className="drawer-scroll">
        <Markdown>{d.body}</Markdown>
      </div>
      <div className="drawer-reply">
        <textarea
          rows={4}
          value={draft}
          placeholder="回复（支持 Markdown，Cmd+Enter 发送）"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div className="drawer-reply-bar">
          {error ? <span className="composer-error">{error}</span> : <span />}
          <button type="button" className="btn primary" disabled={busy || draft.trim() === ''} onClick={() => void send()}>
            发送
          </button>
        </div>
      </div>
    </>
  )
}

function TaskDetail({ t }: { t: Task }): React.JSX.Element {
  return (
    <>
      <div className="drawer-meta">
        <Field label="状态">{TASK_STATUS_LABEL[t.status]}</Field>
        <Field label="优先级">{t.priority}</Field>
        <Field label="负责人">{t.assignee ?? '未认领'}</Field>
        <Field label="分支">{t.branch ? <span className="mono">{t.branch}</span> : '—'}</Field>
        <Field label="发起">{person(t.createdBy)}</Field>
      </div>
      {t.conflicts && t.conflicts.length > 0 ? (
        <div className="drawer-conflicts">
          <div className="field-label">冲突文件</div>
          <ul>
            {t.conflicts.map((f) => (
              <li key={f} className="mono">
                {f}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="drawer-scroll">
        <Markdown>{t.body}</Markdown>
      </div>
    </>
  )
}

function WorkerDetail({ s, current }: { s: SessionRuntime; current?: Task }): React.JSX.Element {
  const select = useStore((st) => st.select)
  const closeDetail = useStore((st) => st.closeDetail)
  return (
    <div className="drawer-scroll">
      <div className="drawer-meta">
        <Field label="角色">{s.role}</Field>
        <Field label="状态">{s.status}</Field>
        <Field label="模型">
          <span className="mono">{s.model}</span>
        </Field>
        <Field label="工作目录">
          <span className="mono">{s.cwd}</span>
        </Field>
        <Field label="当前任务">{current ? `${current.id} ${current.title}` : '无'}</Field>
      </div>
      <button
        type="button"
        className="btn primary"
        onClick={() => {
          select(s.name)
          closeDetail()
        }}
      >
        打开会话
      </button>
    </div>
  )
}

export function DetailDrawer(): React.JSX.Element | null {
  const detailRef = useStore((s) => s.detailRef)
  const discussions = useStore((s) => s.discussions)
  const tasks = useStore((s) => s.tasks)
  const sessions = useStore((s) => s.sessions)
  const closeDetail = useStore((s) => s.closeDetail)
  if (detailRef === null) return null

  let title: string
  let content: React.JSX.Element
  const kind = detailKindOf(detailRef)
  if (kind === 'session') {
    const name = detailRef.slice(WORKER_REF_PREFIX.length)
    const session = sessions.find((s) => s.name === name)
    title = name
    content = session ? (
      <WorkerDetail s={session} current={tasks.find((t) => t.assignee === name && !isTaskDone(t))} />
    ) : (
      <div className="empty-hint">未找到该会话</div>
    )
  } else if (kind === 'task') {
    const task = tasks.find((t) => t.id === detailRef)
    title = task ? `${task.id} ${task.title}` : detailRef
    content = task ? <TaskDetail t={task} /> : <div className="empty-hint">未找到该任务</div>
  } else if (kind === 'discussion') {
    const d = discussions.find((x) => x.id === detailRef)
    title = d ? `${d.id} ${d.title}` : detailRef
    content = d ? <DiscussionDetail key={d.id} d={d} /> : <div className="empty-hint">未找到该讨论</div>
  } else {
    title = detailRef
    content = <div className="empty-hint">无法显示该引用的详情</div>
  }

  return (
    <div className="drawer" role="dialog" aria-label="详情" data-testid="detail-drawer">
      <div className="drawer-head">
        <span className="drawer-title">{title}</span>
        <button type="button" aria-label="关闭" onClick={closeDetail}>
          ✕
        </button>
      </div>
      {content}
    </div>
  )
}
