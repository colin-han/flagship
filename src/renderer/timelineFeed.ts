import { useMemo, useState, useSyncExternalStore } from 'react'
import { compareEntries, type TimelineCursor, type TimelineEntry, type TimelinePage, type TimelineQuery, type TimelineUpdate } from '@shared/timeline'
import type { FlagshipEvent } from '@shared/types'

/**
 * 时间线的按需加载（docs/requirements/unified-timeline.md §12）：只留读到的部分，向上滚动再取更早的。
 * 主时间线和每个详情各有一份；事件推送来了只取新增的。
 */

/** 每次读这么多条 */
export const FEED_PAGE = 150
/** 展开组内更早的消息时，每次读这么多条 */
export const GROUP_PAGE = 20
/** 事件连着来时，合起来读一次 */
const BATCH_MS = 60

export interface FeedApi {
  timelinePage(req: TimelineQuery & { before?: TimelineCursor; limit: number; until?: { seq: number; grouped: boolean } }): Promise<TimelinePage>
  timelineGroup(where: NonNullable<TimelineQuery['where']>, object: string, before: TimelineCursor, limit: number): Promise<TimelinePage>
  timelineUpdate(q: TimelineQuery, after: number, changed: number[]): Promise<TimelineUpdate>
}

export interface FeedState {
  /** 按时间升序 */
  entries: readonly TimelineEntry[]
  counts: Readonly<Record<string, number>>
  /** 第一段读到了 */
  ready: boolean
  /** 还有更早的 */
  more: boolean
  /** 从这里往后是连续的；更早的只零星读了几条，不能当作完整的时间线显示 */
  cursor?: TimelineCursor
  error?: string
}

const EMPTY: FeedState = { entries: [], counts: {}, ready: false, more: false }

export class TimelineFeed {
  private state: FeedState = EMPTY
  private readonly byseq = new Map<number, TimelineEntry>()
  private cursor: TimelineCursor | undefined
  private upTo = 0
  private readonly listeners = new Set<() => void>()
  /** 请求排队执行，免得较早的结果盖掉较新的 */
  private chain: Promise<void> = Promise.resolve()
  private readonly changed = new Set<number>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private loadingOlder = false
  private stale = true

  constructor(
    private readonly api: FeedApi,
    private readonly query: TimelineQuery
  ) {}

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    if (this.stale) this.poke()
    return () => void this.listeners.delete(fn)
  }
  get watched(): boolean {
    return this.listeners.size > 0
  }
  readonly snapshot = (): FeedState => this.state

  /** 有新事件，或这几条的内容变了。没人在看时只记下，下次看到再读。 */
  poke(seqs: readonly number[] = []): void {
    for (const s of seqs) if (this.byseq.has(s)) this.changed.add(s)
    this.stale = true
    if (this.listeners.size === 0 || this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.refresh()
    }, this.state.ready ? BATCH_MS : 0)
  }

  private run(job: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(job).catch((e: unknown) => this.publish({ error: e instanceof Error ? e.message : String(e) }))
    return this.chain
  }

  private publish(patch: Partial<FeedState>): void {
    this.state = { ...this.state, ...patch }
    for (const l of this.listeners) l()
  }

  private merge(page: Pick<TimelinePage, 'entries' | 'counts'>, patch: Partial<FeedState>): void {
    for (const e of page.entries) this.byseq.set(e.seq, e)
    this.publish({ entries: page.entries.length === 0 ? this.state.entries : [...this.byseq.values()].sort(compareEntries), counts: { ...this.state.counts, ...page.counts }, error: undefined, ...patch })
  }

  private async first(): Promise<void> {
    const p = await this.api.timelinePage({ ...this.query, limit: FEED_PAGE })
    this.byseq.clear()
    this.cursor = p.cursor
    this.upTo = p.upTo
    this.state = { ...this.state, entries: [], counts: {} }
    this.merge(p, { ready: true, more: p.more, cursor: p.cursor })
  }

  private refresh(): Promise<void> {
    return this.run(async () => {
      this.stale = false
      const changed = [...this.changed]
      this.changed.clear()
      if (!this.state.ready) return this.first()
      const u = await this.api.timelineUpdate(this.query, this.upTo, changed)
      if (u.reset) return this.first()
      this.upTo = u.upTo
      if (u.entries.length > 0) this.merge(u, {})
    })
  }

  /** 往前再读一段。 */
  older(): Promise<void> {
    if (this.loadingOlder || !this.state.more) return Promise.resolve()
    this.loadingOlder = true
    return this.run(async () => {
      try {
        const p = await this.api.timelinePage({ ...this.query, before: this.cursor, limit: FEED_PAGE })
        this.cursor = p.cursor
        this.merge(p, { more: p.more, cursor: p.cursor })
      } finally {
        this.loadingOlder = false
      }
    })
  }

  /** 读到 seq 为止；已经在的不再读。返回它现在在不在。 */
  async reach(seq: number, grouped: boolean): Promise<boolean> {
    if (!this.byseq.has(seq) || (this.cursor !== undefined && compareEntries(this.byseq.get(seq) as TimelineEntry, this.cursor) < 0)) {
      await this.run(async () => {
        const p = await this.api.timelinePage({ ...this.query, ...(this.cursor ? { before: this.cursor } : {}), limit: FEED_PAGE, until: { seq, grouped } })
        this.cursor = p.cursor
        this.merge(p, { ready: true, more: p.more, cursor: p.cursor })
      })
    }
    return this.byseq.has(seq)
  }

  /** 某个组里 before 之前的消息。 */
  group(object: string, before: TimelineCursor): Promise<void> {
    return this.run(async () => this.merge(await this.api.timelineGroup(this.query.where ?? {}, object, before, GROUP_PAGE), {}))
  }
}

/** 最近看过的留着：后退、切回主入口时马上能显示。 */
const KEEP = 8
const feeds = new Map<string, TimelineFeed>()

export function feedFor(key: string, query: TimelineQuery, api: FeedApi = window.flagship): TimelineFeed {
  const id = `${key}\n${JSON.stringify(query)}`
  const f = feeds.get(id) ?? new TimelineFeed(api, query)
  feeds.delete(id)
  feeds.set(id, f)
  for (const [old, x] of [...feeds].slice(0, Math.max(0, feeds.size - KEEP))) if (!x.watched) feeds.delete(old)
  return f
}

/** 来了一条事件（或一条事件的送达情况变了）。 */
export function feedEvent(e: Pick<FlagshipEvent, 'seq'>): void {
  for (const f of feeds.values()) f.poke([e.seq])
}

/** 看板变了：任务留言的送达情况没有单独的事件，重读仍在等的那些。 */
export function feedBoardChanged(): void {
  for (const f of feeds.values()) f.poke(f.snapshot().entries.filter((e) => e.delivery !== undefined).slice(-20).map((e) => e.seq))
}

/** 换项目：编号会重复，全部丢掉。 */
export function resetFeeds(): void {
  feeds.clear()
}

export function useFeed(slug: string, query: TimelineQuery): { feed: TimelineFeed; state: FeedState } {
  const key = JSON.stringify(query)
  const feed = useMemo(() => feedFor(slug, JSON.parse(key) as TimelineQuery), [slug, key])
  const state = useSyncExternalStore(feed.subscribe, feed.snapshot)
  // 换了筛选条件，或讨论多关联了一个任务：新的读到之前先显示原来的，不闪空白
  const [last, setLast] = useState({ slug, feed, state })
  if (state.ready && last.state !== state) setLast({ slug, feed, state })
  return state.ready || state.error !== undefined || last.slug !== slug ? { feed, state } : last
}
