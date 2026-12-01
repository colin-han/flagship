import { useCallback, useEffect, useState } from 'react'
import type { FlagshipEvent } from '@shared/types'
import type { XStatus, XThread } from '@shared/crossProject'
import { themeColorOf } from '@shared/projectTheme'
import { useStore } from '../store'
import { errMsg } from '../newProjectLogic'
import { Markdown } from './Markdown'
import { ProjectIconView } from './ProjectIconView'

/**
 * 跨项目卡片（D-68 / TK-362）：时间线上显示 X-n 的对方项目、类型、状态与最新一条摘要；展开看完整往返记录。
 * 「对本项目 architect 说」只把 `@architect X-n` 填进主入口输入框，仍走正常的用户输入，不另开通道。
 */

const KIND_TEXT = { question: '问答', request: '请求' } as const
const STATUS_TEXT: Record<XStatus, string> = { active: '进行中', ended: '已结束', void: '已作废' }
const SUMMARY_MAX = 120

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX)}…` : line
}

function timeText(ms: number): string {
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString()
}

export function CrossProjectCard({ event }: { event: FlagshipEvent }): React.JSX.Element {
  const slug = useStore((s) => s.currentSlug)
  const projects = useStore((s) => s.projects)
  const architect = useStore((s) => s.sessions.find((x) => x.role === 'architect')?.name)
  const draftText = useStore((s) => (slug ? s.mainDrafts[slug]?.text : undefined) ?? '')
  const patchMainDraft = useStore((s) => s.patchMainDraft)
  const requestFocus = useStore((s) => s.requestFocus)
  const id = event.ref ?? ''
  const [thread, setThread] = useState<XThread | null>(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 读取话题全文：挂载时取一次，展开时再取一次（对方可能又回复了）
  const fetchThread = useCallback(
    (): Promise<void> =>
      window.flagship
        .crossProjectThreads(slug ?? '')
        .then((all) => {
          setThread(all.find((t) => t.id === id) ?? null)
          setError(null)
        })
        .catch((e: unknown) => setError(`读取跨项目话题失败：${errMsg(e)}`)),
    [slug, id]
  )

  useEffect(() => {
    if (!slug) return
    let alive = true
    void window.flagship
      .crossProjectThreads(slug)
      .then((all) => {
        if (!alive) return
        setThread(all.find((t) => t.id === id) ?? null)
        setError(null)
      })
      .catch((e: unknown) => {
        if (alive) setError(`读取跨项目话题失败：${errMsg(e)}`)
      })
    return () => {
      alive = false
    }
  }, [slug, id])

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (next) void fetchThread()
  }

  const say = (): void => {
    if (!slug) return
    const mention = architect ? `@${architect} ` : ''
    const sep = draftText.trim() === '' || draftText.endsWith(' ') || draftText.endsWith('\n') ? '' : ' '
    const text = `${draftText}${sep}${mention}${id} `
    patchMainDraft(slug, { text, caret: text.length })
    requestFocus('main')
  }

  const other = thread ? (thread.from === slug ? thread.to : thread.from) : undefined
  const otherName = thread ? (thread.from === slug ? thread.toName : thread.fromName) : id
  const peer = other ? projects.find((p) => p.slug === other) : undefined
  const color = peer ? (peer.themeColor ?? themeColorOf(peer, projects)) : undefined
  const last = thread?.messages[thread.messages.length - 1]
  const status: XStatus | undefined = thread?.status

  return (
    <div className={`cross-card${status && status !== 'active' ? ' closed' : ''}`} data-testid="cross-card" data-xid={id} style={color ? { borderLeftColor: color } : undefined}>
      <div className="cross-card-head">
        <span className="cross-card-peer">
          <ProjectIconView project={peer ?? { slug: other ?? '', name: otherName }} size={22} />
          <span className="cross-card-name" style={color ? { color } : undefined}>{otherName}</span>
        </span>
        <span className="cross-card-id">{id}</span>
        {thread ? <span className="tag tag-neutral">{KIND_TEXT[thread.kind]}</span> : null}
        {status ? <span className={`tag tag-${status}`} data-testid="cross-card-status">{STATUS_TEXT[status]}</span> : null}
      </div>
      <div className="cross-card-summary">{last ? firstLine(last.body) : firstLine(event.text)}</div>
      {error ? <div className="field-error">{error}</div> : null}
      <div className="cross-card-actions">
        <button type="button" className="btn small" onClick={toggle} aria-expanded={open} data-testid="cross-card-toggle">
          {open ? '收起' : '展开全文'}
        </button>
        {status === 'active' && architect ? (
          <button type="button" className="btn small" onClick={say} data-testid="cross-card-say">
            对本项目 architect 说
          </button>
        ) : null}
      </div>
      {open && thread ? (
        <div className="cross-card-thread" data-testid="cross-card-thread">
          {thread.messages.map((m) => (
            <div key={m.n} className="cross-card-msg">
              <div className="cross-card-msg-head">
                <span>{m.from === slug ? '本项目' : otherName}</span>
                <span className="event-time">{timeText(m.at)}</span>
              </div>
              <Markdown>{m.body}</Markdown>
            </div>
          ))}
          {thread.status !== 'active' && thread.endReason ? <div className="cross-card-end">{thread.endReason}</div> : null}
        </div>
      ) : null}
    </div>
  )
}
