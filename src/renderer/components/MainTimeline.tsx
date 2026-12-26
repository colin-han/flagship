import { forwardRef, useDeferredValue, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { DEFAULT_MAIN_ENTRY_VIEW } from '@shared/conversationGroups'
import type { TimelineEntry } from '@shared/timeline'
import { showStartCard } from '../onboardingLogic'
import { useStore } from '../store'
import { useFeed } from '../timelineFeed'
import { criteriaOf, EMPTY_FILTER, isFilterActive, loadLastSeen, saveLastSeen, searchCriteria, stepHit, type TimelineFilter } from '../timelineView'
import { SetupChatCard } from './SetupChatCard'
import { Timeline, type TimelineHandle } from './timeline/Timeline'
import { TimelineToolbar } from './TimelineToolbar'

const storage = (): Storage | undefined => (typeof localStorage === 'undefined' ? undefined : localStorage)
const NO_HITS: number[] = []

/** 跳到未读（TK-212）：按项目记住看到哪一条；打开项目时算一次"上次之后的新消息"，点击跳过去。 */
function UnreadBar({ slug, onJump }: { slug: string; onJump(seq: number): void }): React.JSX.Element | null {
  const [since] = useState(() => loadLastSeen(storage(), slug))
  const [unread, setUnread] = useState<{ count: number; firstSeq: number } | null>(null)
  useEffect(() => {
    if (since === undefined) return
    let alive = true
    window.flagship
      .timelineUnread(since)
      .then((u) => alive && u.firstSeq !== undefined && setUnread({ count: u.count, firstSeq: u.firstSeq }))
      .catch(() => undefined) // 只是提示，读不到就不显示
    return () => {
      alive = false
    }
  }, [since])
  if (!unread) return null
  return (
    <div className="timeline-unread" data-testid="timeline-unread">
      <button
        type="button"
        className="btn small primary"
        onClick={() => {
          onJump(unread.firstSeq)
          setUnread(null)
        }}
      >
        有 {unread.count} 条新消息 · 跳到第一条未读
      </button>
      <button type="button" className="reply-bar-close" aria-label="关闭未读提示" onClick={() => setUnread(null)}>
        ×
      </button>
    </div>
  )
}

/** 主时间线：工具条（搜索、过滤）、未读提示和时间线本身。换项目时由调用方用 key 重建。 */
export const MainTimeline = forwardRef<Pick<TimelineHandle, 'toBottom'>, { slug: string; startCard: React.ReactNode; startDismissed: boolean; empty: React.ReactNode; onReply(e: TimelineEntry): void }>(function MainTimeline({ slug, startCard, startDismissed, empty, onReply }, ref) {
  const reportError = useStore((s) => s.reportError)
  const viewMode = useStore((s) => s.settings?.settings.mainEntryView) ?? DEFAULT_MAIN_ENTRY_VIEW
  const [filter, setFilterState] = useState<TimelineFilter>(EMPTY_FILTER)
  const query = useMemo(() => (isFilterActive(filter) ? { where: criteriaOf(filter) } : {}), [filter])
  const { state } = useFeed(slug, query)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const timeline = useRef<TimelineHandle>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const latest = state.entries.at(-1)?.seq ?? 0

  const [actors, setActors] = useState<readonly string[]>([])
  const loadActors = (): void => void window.flagship.timelineActors().then(setActors, (e: unknown) => reportError(`读取会话列表失败：${e instanceof Error ? e.message : String(e)}`))

  const [text, setText] = useState('')
  const words = useDeferredValue(text.trim())
  const [found, setFound] = useState<{ words: string; hits: number[] }>({ words: '', hits: NO_HITS })
  const [hitIdx, setHitIdx] = useState(-1)
  useEffect(() => {
    if (words === '') return
    let alive = true
    const where = searchCriteria(filter)
    Promise.resolve(where ? window.flagship.timelineSearch(where, words) : NO_HITS)
      .then((hits) => alive && setFound({ words, hits }))
      .catch((e: unknown) => alive && reportError(`搜索失败：${e instanceof Error ? e.message : String(e)}`))
    return () => {
      alive = false
    }
  }, [words, filter, latest, reportError])
  const hits = words === '' ? NO_HITS : found.hits
  const search = useMemo(() => ({ query: words, hits: new Set(hits), current: hits[hitIdx] ?? null }), [words, hits, hitIdx])
  const step = (dir: 1 | -1): void => {
    const i = stepHit(hits, hitIdx, dir)
    setHitIdx(i)
    if (i >= 0) timeline.current?.jumpTo(hits[i] as number, { smooth: false })
  }
  const setFilter = (f: TimelineFilter): void => {
    setFilterState(f)
    setHitIdx(-1)
    timeline.current?.toBottom()
  }
  // ⌘F：聚焦时间线搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.code !== 'KeyF') return
      e.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useImperativeHandle(ref, () => ({ toBottom: () => timeline.current?.toBottom() }), [])

  // 别处要求跳到某条消息（状态窗口、详情里引用的消息）
  const mainJump = useStore((s) => s.mainJump)
  useEffect(() => {
    if (mainJump === null || !state.ready) return
    useStore.getState().clearMainJump()
    timeline.current?.jumpTo(mainJump, { smooth: false })
  }, [mainJump, state.ready])

  const filtering = isFilterActive(filter)
  return (
    <>
      <TimelineToolbar
        ref={searchRef}
        query={text}
        onQuery={(q) => {
          setText(q)
          setHitIdx(-1)
        }}
        hits={hits.length}
        current={hitIdx}
        onStep={step}
        filter={filter}
        onFilter={setFilter}
        actors={actors}
        onOpenActors={loadActors}
      />
      <UnreadBar slug={slug} onJump={(seq) => timeline.current?.jumpTo(seq, { smooth: false })} />
      <div className="timeline" ref={scrollerRef} data-testid="timeline">
        <SetupChatCard slug={slug} />
        {!filtering && !state.more && showStartCard(state.ready, state.entries, startDismissed) ? startCard : null}
        <Timeline
          ref={timeline}
          slug={slug}
          query={query}
          scrollerRef={scrollerRef}
          grouped={viewMode === 'grouped' && filter.object === undefined}
          filter={filter}
          search={search}
          onReply={onReply}
          onSeen={(upTo) => saveLastSeen(storage(), slug, upTo)}
          empty={empty}
        />
      </div>
    </>
  )
})
