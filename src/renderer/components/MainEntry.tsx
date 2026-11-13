import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FlagshipEvent } from '@shared/types'
import { useStore } from '../store'
import { Markdown } from './Markdown'
import { ReleaseBanner } from './ReleaseBanner'
import { UpdateBanner } from './UpdateBanner'
import { buildRouting, shortTarget, type Route } from '../routing'
import { groupTimeline, type TimelineItem } from '../timelineGroups'
import { RestartHint, useRestartBlocker } from '../useRestartBlocker'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function kindClass(kind: FlagshipEvent['kind']): string {
  if (kind === 'user_input') return 'ev-user'
  if (kind === 'routed') return 'ev-routed'
  if (kind === 'post_to_user') return 'ev-post'
  if (kind === 'error' || kind === 'session_env_mismatch') return 'ev-error'
  return 'ev-info'
}

function formatTime(ts: string): string {
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleTimeString('zh-CN', { hour12: false })
}

function RouteBadges({ routes, pending }: { routes: Route[]; pending: boolean }): React.JSX.Element | null {
  const slug = useStore((s) => s.currentSlug)
  if (routes.length === 0) return pending ? <span className="route-badge pending">分诊中…</span> : null
  return (
    <span className="route-badges">
      {routes.map((r) => (
        <span key={r.seq} className="route-badge" title={r.summary}>
          → {shortTarget(r.target, slug)}
        </span>
      ))}
    </span>
  )
}

function EventRow({ event, routes, pending }: { event: FlagshipEvent; routes?: Route[]; pending?: boolean }): React.JSX.Element {
  const openDetail = useStore((s) => s.openDetail)
  const cls = kindClass(event.kind)
  const summary = event.text.split('\n')[0]
  return (
    <div className={`event ${cls}`}>
      <div className="event-head">
        <span className="event-time">{formatTime(event.ts)}</span>
        <span className="event-actor">{event.actor}</span>
        <span className="event-kind">{event.kind}</span>
        {event.kind === 'user_input' ? <RouteBadges routes={routes ?? []} pending={pending === true} /> : null}
        {event.ref ? (
          <button type="button" className="event-ref" onClick={() => openDetail(event.ref as string)}>
            {event.ref}
          </button>
        ) : null}
      </div>
      {event.kind === 'post_to_user' ? (
        <Markdown>{event.text}</Markdown>
      ) : event.kind === 'user_input' || event.kind === 'routed' ? (
        <div className="event-text">{event.text}</div>
      ) : (
        <div className="event-text event-oneline" title={event.text}>
          {summary}
        </div>
      )}
    </div>
  )
}

function EventGroup({ group, expanded, onToggle }: { group: Extract<TimelineItem, { type: 'group' }>; expanded: boolean; onToggle(): void }): React.JSX.Element {
  const { summary, events } = group
  const range = summary.from === summary.to ? formatTime(summary.from) : `${formatTime(summary.from)}–${formatTime(summary.to)}`
  return (
    <div className={`event-group${summary.alert ? ' alert' : ''}`} data-testid="event-group">
      <button type="button" className="event-group-head" aria-expanded={expanded} onClick={onToggle}>
        <span className="caret">{expanded ? '▾' : '▸'}</span>
        <span className="event-group-summary">{[`${summary.count} 条事件`, range, ...summary.segments].join(' · ')}</span>
      </button>
      {expanded ? (
        <div className="event-group-body">
          {events.map((e) => (
            <EventRow key={e.seq} event={e} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function MainEntry(): React.JSX.Element {
  const events = useStore((s) => s.events)
  // 展开状态以组首个事件的 seq 为键，仅保存在本组件中（不持久化）；新事件追加进末尾分组时键不变，状态保持。
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<number>>(new Set())
  // 已关联到用户输入的 routed 事件不再单独显示，转发目标以角标形式显示在用户消息上。
  const routing = useMemo(() => buildRouting(events), [events])
  const items = useMemo(() => groupTimeline(events.filter((e) => !routing.hidden.has(e.seq))), [events, routing])
  const toggleGroup = (key: number): void =>
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      return next
    })
  const sendUserInput = useStore((s) => s.sendUserInput)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  // 未发送的内容或进行中的发送：新版本安装后的自动重启会等待。
  const dirty = draft.trim() !== '' || sending
  useRestartBlocker('main-entry', dirty)
  const listRef = useRef<HTMLDivElement>(null)
  const stickBottom = useRef(true)

  useLayoutEffect(() => {
    const el = listRef.current
    if (el && stickBottom.current) el.scrollTop = el.scrollHeight
  }, [events])

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  async function submit(): Promise<void> {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    setSendError(null)
    try {
      await sendUserInput(text)
      setDraft('')
      stickBottom.current = true
    } catch (e) {
      setSendError(`发送失败：${errMsg(e)}`)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="main-entry">
      <UpdateBanner />
      <ReleaseBanner />
      <div
        className="timeline"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget
          stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {events.length === 0 ? <div className="empty-hint">还没有事件。在下方输入需求，交给 triage 会话处理。</div> : null}
        {items.map((item) =>
          item.type === 'event' ? (
            <EventRow key={item.event.seq} event={item.event} routes={routing.routes.get(item.event.seq)} pending={routing.pending.has(item.event.seq)} />
          ) : (
            <EventGroup key={`g${item.key}`} group={item} expanded={expandedGroups.has(item.key)} onToggle={() => toggleGroup(item.key)} />
          )
        )}
      </div>
      <div className="composer">
        <RestartHint active={dirty} />
        {sendError ? <div className="composer-error">{sendError}</div> : null}
        <textarea
          value={draft}
          rows={3}
          placeholder="对团队说点什么（Enter 发送，Shift+Enter 换行）"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // 输入法选词时的 Enter 不算发送
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault()
              void submit()
            }
          }}
        />
        <button type="button" className="btn primary" disabled={sending || !draft.trim()} onClick={() => void submit()}>
          发送
        </button>
      </div>
    </div>
  )
}
