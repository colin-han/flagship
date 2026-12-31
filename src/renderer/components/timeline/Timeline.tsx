import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { questionComments } from '@flagship/board-core'
import { deriveInputStatuses } from '@shared/inputStatus'
import { movedInputs } from '@shared/moveInput'
import { replyIndex } from '@shared/reply'
import { compareEntries, type TimelineCursor, type TimelineEntry, type TimelineQuery } from '@shared/timeline'
import { newestInGroup } from '../../eventStyle'
import { pendingApprovalSeqs } from '../../monitorLogic'
import { buildRouting } from '../../routing'
import { useStore } from '../../store'
import { GROUP_PAGE, useFeed } from '../../timelineFeed'
import { layoutTimeline, standIn, type ObjectGroup } from '../../timelineLayout'
import { EMPTY_FILTER, isFilterActive, type TimelineFilter } from '../../timelineView'
import { useAgentRequests } from '../../useAgentRequests'
import { useNow } from '../../useNow'
import { AgentRequestsCtx } from '../AgentConfirmDialog'
import { TimelineCtx, type TimelineView } from './context'
import { EventRow, type RowState } from './EventRow'
import { EventGroup, ObjectGroupBlock } from './Groups'
import { useTimelineScroll } from './useTimelineScroll'

export interface JumpOptions {
  smooth?: boolean
  block?: ScrollLogicalPosition
  /** 滚到后闪一下 */
  mark?: boolean
}

export interface TimelineHandle {
  /** 滚到某条消息；没读到的先读 */
  jumpTo(seq: number, o?: JumpOptions): void
  /** 详情里：滚到第 no 条讨论记录 / 留言 */
  jumpToNo(no: number, o?: JumpOptions): void
  toBottom(): void
}

interface Props {
  slug: string
  query: TimelineQuery
  /** 包着时间线的滚动区 */
  scrollerRef: React.RefObject<HTMLElement | null>
  /** 详情面板所属的对象；主时间线没有 */
  scope?: string
  grouped?: boolean
  filter?: TimelineFilter
  search?: { query: string; hits: ReadonlySet<number>; current: number | null }
  /** 打开时停在哪里：底部（默认）、第几条记录，或不动 */
  start?: 'bottom' | 'stay' | { no: number }
  onReply(e: TimelineEntry): void
  onRevision?(before: number): void
  /** 看到了最新的一条 */
  onSeen?(upTo: number): void
  /** 没有内容时显示 */
  empty?: React.ReactNode
}

const NO_SEARCH = { query: '', hits: new Set<number>(), current: null }
const HIGHLIGHT_MS = 2000

/** 时间线：主入口和话题、任务、计划任务、Monitor 的详情都用它（docs/requirements/unified-timeline.md §4、§12）。 */
export const Timeline = forwardRef<TimelineHandle, Props>(function Timeline({ slug, query, scrollerRef, scope, grouped = false, filter = EMPTY_FILTER, search = NO_SEARCH, start = 'bottom', onReply, onRevision, onSeen, empty }, ref) {
  const { feed, state } = useFeed(slug, query)
  const { entries, counts, ready, more, cursor } = state
  const listRef = useRef<HTMLDivElement>(null)
  const now = useNow()
  const agentRequests = useAgentRequests()
  const sessions = useStore((s) => s.sessions)
  const monitors = useStore((s) => s.monitors)
  const discussions = useStore((s) => s.discussions)
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set())
  const [starts, setStarts] = useState<ReadonlyMap<string, TimelineCursor>>(new Map())
  const [frozenAt, setFrozenAt] = useState<TimelineCursor | undefined>(undefined)
  const [highlight, setHighlight] = useState<number | null>(null)

  const routing = useMemo(() => buildRouting([...entries]), [entries])
  const statuses = useMemo(() => deriveInputStatuses(entries, routing, new Set(sessions.filter((x) => x.status === 'busy').map((x) => x.name))), [entries, routing, sessions])
  const moved = useMemo(() => movedInputs(entries), [entries])
  const replies = useMemo(() => replyIndex(entries), [entries])
  const pinned = useMemo(() => pendingApprovalSeqs(entries, monitors), [entries, monitors])
  /** 等用户回答的题目：`D-n:第几条`；新建话题时的那组还由提问卡片显示 */
  const asking = useMemo(() => {
    const out = new Set<string>()
    for (const d of discussions) if (d.status === 'needs-user') for (const q of questionComments(d.body)) if (!q.answered) out.add(`${d.id}:${q.index <= 0 ? 'card' : q.index + 1}`)
    return out
  }, [discussions])
  const layout = useMemo(
    () =>
      layoutTimeline({
        entries,
        counts,
        ...(cursor ? { cursor } : {}),
        grouped,
        ...(scope !== undefined ? { scope } : {}),
        filter,
        routing,
        pinned: (e) => pinned.has(e.seq),
        starts,
        ...(frozenAt ? { frozenAt } : {}),
        waiting: (e) => (e.kind === 'question_to_user' ? asking.has(`${e.ref}:card`) : e.objects?.some((o) => o.no !== undefined && asking.has(`${o.object}:${o.no}`)) === true)
      }),
    [entries, counts, cursor, grouped, scope, filter, routing, pinned, starts, frozenAt, asking]
  )
  const newest = useMemo(() => newestInGroup(layout), [layout])

  const older = (): void => void feed.older()
  const latest = entries.at(-1)
  const seen = useRef(onSeen)
  useLayoutEffect(() => {
    seen.current = onSeen
  })
  const markSeen = (): void => {
    const last = feed.snapshot().entries.reduce((m, e) => Math.max(m, e.seq), 0)
    if (last > 0) seen.current?.(last)
  }
  /** 看旧消息或答题时，记下此刻最新的一条：之后来的消息不挪动已有的组 */
  const refreeze = (): void => {
    const last = feed.snapshot().entries.at(-1)
    if (scroll.following()) {
      setFrozenAt(undefined)
      markSeen()
    } else if (last) setFrozenAt((f) => f ?? { ts: last.ts, seq: last.seq })
  }
  const scroll = useTimelineScroll(scrollerRef, listRef, {
    startAtBottom: start === 'bottom',
    onMove: (up) => {
      refreeze()
      const box = scrollerRef.current?.getBoundingClientRect()
      const at = listRef.current?.getBoundingClientRect().top
      // 往上滚到时间线开头附近；详情里时间线上面还有正文等内容，已经在看那些时不加载
      if (up && box && at !== undefined && at > box.top - 200 && at < box.top + box.height / 2) older()
    }
  })

  // 折叠之后可能不足一屏，接着读
  useEffect(() => {
    if (ready && more && listRef.current && scrollerRef.current && listRef.current.offsetHeight < scrollerRef.current.clientHeight) older()
  })
  useEffect(() => {
    if (ready && scroll.following()) markSeen()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在来了新内容时
  }, [ready, latest?.seq])

  const jump = useRef<{ seq: number; tries: number } & Required<JumpOptions> | null>(null)
  const [, retry] = useState(0)
  const openDetail = useStore((s) => s.openDetail)
  const jumpTo = useCallback(
    (seq: number, o: JumpOptions = {}): void => {
      scroll.release()
      void feed.reach(seq, grouped).then((ok) => {
        // 详情里引用的消息可能不属于这个对象：去主时间线看
        if (!ok) return scope !== undefined ? openDetail(`#${seq}`) : undefined
        jump.current = { seq: standIn(feed.snapshot().entries, seq, scope), tries: 0, smooth: o.smooth ?? true, block: o.block ?? 'center', mark: o.mark ?? true }
        retry((n) => n + 1)
      })
    },
    [feed, grouped, scope, scroll, openDetail]
  )
  const jumpToNo = useCallback(
    (no: number, o?: JumpOptions): void => {
      const find = (): TimelineEntry | undefined => feed.snapshot().entries.find((e) => e.objects?.some((x) => x.object === scope && x.no === no))
      void (async () => {
        while (!find() && feed.snapshot().more && feed.snapshot().error === undefined) await feed.older()
        const e = find()
        if (e) jumpTo(e.seq, o)
      })()
    },
    [feed, scope, jumpTo]
  )
  const toBottom = useCallback((): void => {
    setFrozenAt(undefined)
    scroll.toBottom()
    requestAnimationFrame(() => scroll.toBottom())
  }, [scroll])
  useImperativeHandle(ref, () => ({ jumpTo, jumpToNo, toBottom }), [jumpTo, jumpToNo, toBottom])

  const unmark = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(unmark.current), [])
  // 跳转：目标在折叠的组里时先展开，下一次排版后再滚过去
  useLayoutEffect(() => {
    const j = jump.current
    if (!j) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-seq="${j.seq}"]`)
    if (el) {
      jump.current = null
      scroll.reveal(el, j)
      if (!j.mark) return
      clearTimeout(unmark.current)
      unmark.current = setTimeout(() => setHighlight(null), HIGHLIGHT_MS)
      requestAnimationFrame(() => setHighlight(j.seq))
      return
    }
    const target = entries.find((e) => e.seq === j.seq)
    const fold = layout.items.find((it) => it.type === 'group' && it.events.some((e) => e.seq === j.seq))
    const group = target && layout.items.find((it): it is ObjectGroup => it.type === 'object' && it.object === target.home)
    if (j.tries++ > 3 || (!fold && !group)) {
      jump.current = null // 被筛掉了，或已不在时间线里
      return
    }
    requestAnimationFrame(() => {
      if (fold) setOpened((s) => new Set(s).add(j.seq))
      else if (group && target) setStarts((m) => new Map(m).set(group.object, { ts: target.ts, seq: target.seq }))
      retry((n) => n + 1)
    })
  })

  // 打开时停在哪里：只做一次
  const started = useRef(false)
  useEffect(() => {
    if (!ready || started.current) return
    started.current = true
    if (typeof start === 'object') jumpToNo(start.no, { smooth: false, block: 'start', mark: false })
  }, [ready, start, jumpToNo])

  const toggle = (seqs: readonly number[]): void => {
    scroll.release()
    setOpened((s) => {
      const next = new Set(s)
      if (seqs.some((x) => s.has(x))) for (const x of seqs) next.delete(x)
      else next.add(seqs[0] as number)
      return next
    })
  }
  const earlier = (g: ObjectGroup): void => {
    scroll.release()
    void feed.group(g.object, g.start).then(() => {
      const before = feed.snapshot().entries.filter((e) => e.home === g.object && compareEntries(e, g.start) < 0)
      const first = before.at(-GROUP_PAGE) ?? before[0]
      if (first) setStarts((m) => new Map(m).set(g.object, { ts: first.ts, seq: first.seq }))
    })
  }

  const stateOf = (e: TimelineEntry): RowState => ({
    now,
    newest: newest.get(e.seq),
    routes: routing.routes.get(e.seq),
    pending: routing.pending.has(e.seq),
    undelivered: routing.undelivered.has(e.seq),
    movedTo: moved.get(e.seq),
    inputStatus: scope === undefined ? statuses.get(e.seq) : undefined,
    inConversation: layout.grouped.has(e.seq),
    followUp: layout.followUps.has(e.seq)
  })
  const view = useMemo<TimelineView>(
    () => ({
      ...(scope !== undefined ? { scope } : {}),
      idPrefix: scope === undefined ? 'ev-' : 'dev-',
      jumpTo,
      onReply,
      highlight,
      replies,
      query: search.query,
      hits: search.hits,
      currentHit: search.current,
      menuOpened: scroll.menuOpened,
      menuClosed: scroll.menuClosed,
      hold: scroll.release,
      ...(onRevision ? { onRevision } : {})
    }),
    [scope, jumpTo, onReply, highlight, replies, search, scroll, onRevision]
  )
  const fresh = frozenAt === undefined ? 0 : entries.filter((e) => e.message && e.actor !== 'user' && !e.topicUpdate && compareEntries(e, frozenAt) > 0).length

  return (
    <AgentRequestsCtx.Provider value={agentRequests}>
      <TimelineCtx.Provider value={view}>
        <div className="timeline-list" ref={listRef} data-testid={scope === undefined ? 'timeline-list' : 'detail-timeline'} onFocus={refreeze} onBlur={() => requestAnimationFrame(refreeze)}>
          {state.error !== undefined ? (
            <div className="composer-error">
              读取消息失败：{state.error}{' '}
              <button type="button" className="link-btn" onClick={() => feed.poke()}>
                重试
              </button>
            </div>
          ) : null}
          {!ready && state.error === undefined ? (
            <div className="skeleton-list" aria-label="加载中" data-testid="timeline-skeleton">
              {[0, 1, 2, 3, 4].map((i) => (
                <div className="skeleton-row" key={i} style={{ width: `${90 - i * 9}%` }} />
              ))}
            </div>
          ) : null}
          {more ? (
            <button type="button" className="timeline-more" data-testid="timeline-more" onClick={older}>
              还有更早的记录，往上滚动或点击加载
            </button>
          ) : null}
          {ready && !more && layout.items.length === 0 ? isFilterActive(filter) ? <div className="empty-hint">没有符合过滤条件的事件。</div> : empty : null}
          {layout.items.map((it) =>
            it.type === 'event' ? (
              <EventRow key={it.event.seq} event={it.event as TimelineEntry} state={stateOf(it.event as TimelineEntry)} />
            ) : it.type === 'object' ? (
              <ObjectGroupBlock key={it.object} group={it} stateOf={stateOf} onEarlier={earlier} />
            ) : (
              <EventGroup key={`g${it.key}`} group={it} now={now} expanded={it.events.some((e) => opened.has(e.seq))} onToggle={() => toggle(it.events.map((e) => e.seq))} />
            )
          )}
          {fresh > 0 ? (
            <div className="timeline-fresh">
              <button type="button" className="btn small primary" data-testid="timeline-fresh" onClick={toBottom}>
                ↓ {fresh} 条新消息
              </button>
            </div>
          ) : null}
        </div>
      </TimelineCtx.Provider>
    </AgentRequestsCtx.Provider>
  )
})
