import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { TIMELINE_HIDDEN_KINDS } from '../../shared/misroute'
import { isRoutineSessionEvent } from '../../shared/routineEvent'
import { compareEntries, type TimelineCriteria, type TimelineCursor, type TimelineEntry, type TimelinePage, type TimelinePageRequest, type TimelineQuery, type TimelineUpdate } from '../../shared/timeline'
import type { FlagshipEvent } from '../../shared/types'
import { previewTimeline } from '../store/timeline/timelineMigration'
import type { TimelineDb } from '../store/timeline/timelineDb'

/** 界面按需读取时间线（docs/requirements/unified-timeline.md §12）。只读，不改数据库。 */

/** 一次新增超过这么多条就让界面从头读 */
const MAX_NEW = 500
const ALL = 1_000_000

/** 主时间线：同一段对话里更早的消息，以及这些用户消息的转发、重发等记录。处理状态要用，界面自己决定显示哪些。 */
function withContext(db: TimelineDb, seqs: readonly number[]): number[] {
  const all = new Set([...seqs, ...db.conversationOf(seqs)])
  for (const e of db.events()) if (e.inputSeq !== undefined && e.kind !== 'user_input' && all.has(e.inputSeq)) all.add(e.seq)
  return [...all]
}

const countsFor = (db: TimelineDb, q: TimelineQuery, entries: readonly TimelineEntry[]): Record<string, number> => Object.fromEntries([...new Set(entries.flatMap((e) => e.home ?? []))].map((o) => [o, db.homeCount({ where: q.where }, o)]))

/** 要看到 seq，这一段得读到哪里；extra = 它所在的组里、比这一段更早的消息。 */
function reach(db: TimelineDb, q: TimelineQuery, until: { seq: number; grouped: boolean }): { from: TimelineCursor; extra: number[] } | undefined {
  const at = db.cursorOf(until.seq)
  if (!at) return undefined
  const home = until.grouped ? db.timelineEntries([until.seq])[0]?.home : undefined
  const group = !until.grouped ? [] : home !== undefined ? db.homeMessages({ where: q.where }, home, undefined, ALL, at) : db.conversationOf([until.seq])
  const last = group.flatMap((s) => db.cursorOf(s) ?? []).sort(compareEntries).at(-1)
  return { from: last ?? at, extra: group }
}

export function readPage(db: TimelineDb, req: TimelinePageRequest): TimelinePage {
  const main = req.of === undefined
  const target = req.until && reach(db, req, req.until)
  const seqs = target
    ? req.before && compareEntries(target.from, req.before) >= 0
      ? []
      : db.slice(req, req.before, req.limit, target.from)
    : db.slice(req, req.before, req.limit)
  const cursor = (seqs[0] === undefined ? undefined : db.cursorOf(seqs[0])) ?? req.before
  const wanted = [...seqs, ...(target?.extra ?? [])]
  const entries = db.timelineEntries(main ? withContext(db, wanted) : wanted)
  return {
    entries,
    ...(cursor ? { cursor } : {}),
    more: cursor !== undefined && db.slice(req, cursor, 1).length > 0,
    counts: main ? countsFor(db, req, entries) : {},
    upTo: db.maxSeq()
  }
}

/** 主时间线某个组里更早的消息。 */
export function readGroup(db: TimelineDb, where: TimelineCriteria, object: string, before: TimelineCursor, limit: number): TimelinePage {
  const entries = db.timelineEntries(withContext(db, db.homeMessages({ where }, object, before, limit)))
  return { entries, more: false, counts: { [object]: db.homeCount({ where }, object) }, upTo: db.maxSeq() }
}

/** after 之后新增的，加上 changed 指定的、以及归属因此变化的（新建对象时，促成它的消息多了一个所属对象）。 */
export function readUpdate(db: TimelineDb, q: TimelineQuery, after: number, changed: readonly number[]): TimelineUpdate {
  const upTo = db.maxSeq()
  const seqs = db.newer(q, after, MAX_NEW + 1)
  if (seqs.length > MAX_NEW) return { entries: [], counts: {}, upTo, reset: true }
  const fresh = db.timelineEntries(seqs)
  const created = new Set(fresh.flatMap((e) => (e.message ? [] : (e.objects ?? []).map((o) => o.object))))
  const origins = [...created].flatMap((o) => db.originsOf(o))
  const known = [...changed, ...origins]
  const entries = db.timelineEntries([...(q.of === undefined ? withContext(db, seqs) : seqs), ...known])
  return { entries, counts: q.of === undefined ? countsFor(db, q, entries) : {}, upTo }
}

export function readSearch(db: TimelineDb, where: TimelineCriteria, query: string): number[] {
  return db.searchTimeline({ where }, query.trim().split(/\s+/).filter((t) => t !== ''))
}

/** 别人发来的才算新消息；时间线里不显示的不算。 */
const countsAsNew = (e: FlagshipEvent): boolean => e.actor !== 'user' && e.kind !== 'routed' && !TIMELINE_HIDDEN_KINDS.has(e.kind) && !isRoutineSessionEvent(e)

export function readUnread(events: readonly FlagshipEvent[], after: number): { count: number; firstSeq?: number } {
  const fresh = events.filter((e) => e.seq > after && countsAsNew(e))
  return { count: fresh.length, ...(fresh[0] ? { firstSeq: fresh[0].seq } : {}) }
}

/** 出现过的发送者，按次数降序。 */
export function readActors(events: readonly FlagshipEvent[]): string[] {
  const n = new Map<string, number>()
  for (const e of events) if (!TIMELINE_HIDDEN_KINDS.has(e.kind)) n.set(e.actor, (n.get(e.actor) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([a]) => a)
}

/** 没能启用数据库的项目，把旧文件读进内存来显示；文件变了才重读。 */
export class TimelinePreview {
  private last: { key: string; db: Promise<TimelineDb> } | undefined

  constructor(private readonly dir: string) {}

  async open(): Promise<TimelineDb> {
    const parts = await Promise.all(['events.jsonl', 'discussions', 'tasks'].map((n) => stat(join(this.dir, n)).then((s) => `${s.size}:${s.mtimeMs}`, () => '-')))
    const key = parts.join('|')
    if (this.last?.key !== key) {
      this.close()
      const db = previewTimeline(this.dir)
      this.last = { key, db }
      db.catch(() => {
        if (this.last?.db === db) this.last = undefined
      })
    }
    return (this.last as { db: Promise<TimelineDb> }).db
  }

  close(): void {
    void this.last?.db.then((d) => d.close(), () => undefined)
    this.last = undefined
  }
}
