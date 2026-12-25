import { compareEntries, entryBody, type TimelineCursor, type TimelineEntry } from '@shared/timeline'
import { arrangeConversations } from '@shared/conversationGroups'
import { responsesByInput } from '@shared/inputStatus'
import { TIMELINE_HIDDEN_KINDS } from '@shared/misroute'
import type { Routing } from '@shared/routing'
import { classifyEvents, foldEvents, standsAlone, type TimelineItem } from './timelineGroups'
import { filterEvents, type TimelineFilter } from './timelineView'

/** 时间线怎么排（纯函数，docs/requirements/unified-timeline.md §4、§12）。 */

/** 每个对象的组默认显示最近几条 */
export const GROUP_RECENT = 3

/** 同一个对象里说的话合成的一组 */
export interface ObjectGroup {
  type: 'object'
  object: string
  /** 显示出来的，按时间升序 */
  events: TimelineEntry[]
  /** 前面还有几条没显示 */
  hidden: number
  /** 从哪条开始显示；更早的只有待回答的提问 */
  start: TimelineCursor
}

export type LayoutItem = TimelineItem | ObjectGroup

export interface LayoutInput {
  /** 按时间升序 */
  entries: readonly TimelineEntry[]
  counts: Readonly<Record<string, number>>
  /** 从这里往后是连续的；没有 = 全部读到了 */
  cursor?: TimelineCursor
  /** 按对象和对话分组；详情面板里、以及只看某个对象时按时间排 */
  grouped: boolean
  /** 详情面板所属的对象 */
  scope?: string
  filter: TimelineFilter
  routing: Routing
  /** 除了沟通消息，还有哪些要单独显示 */
  pinned: (e: TimelineEntry) => boolean
  /** 展开过的组从哪条开始显示 */
  starts: ReadonlyMap<string, TimelineCursor>
  /** 用户正在看旧消息或答题：在此之后来的消息不挪动已有的组 */
  frozenAt?: TimelineCursor
  /** 还没回答的提问：始终显示 */
  waiting: (e: TimelineEntry) => boolean
}

export interface Layout {
  items: LayoutItem[]
  /** 排在某条输入下面的回应 */
  grouped: ReadonlySet<number>
  followUps: ReadonlySet<number>
}

/** 提问卡片和它的题目记录只显示一个：主时间线显示卡片，详情里显示题目。 */
const duplicate = (e: TimelineEntry, scope: string | undefined): boolean => (scope === undefined ? e.inCard === true : e.kind === 'question_to_user')

/** 题目与提问卡片互为替身：跳转到没显示的那个时，改跳到另一个。 */
export function standIn(entries: readonly TimelineEntry[], seq: number, scope?: string): number {
  const e = entries.find((x) => x.seq === seq)
  if (!e || !duplicate(e, scope)) return seq
  const other = entries.find((x) => x.home === e.home && x !== e && (scope === undefined ? x.kind === 'question_to_user' : x.inCard === true))
  return other?.seq ?? seq
}

const mergeSorted = <T extends { at: TimelineCursor }>(a: T[], b: T[]): T[] => [...a, ...b].sort((x, y) => compareEntries(x.at, y.at))

export function layoutTimeline(o: LayoutInput): Layout {
  const inRange = (c: TimelineCursor): boolean => o.cursor === undefined || compareEntries(c, o.cursor) >= 0
  const shown = filterEvents(
    o.entries.filter((e) => !o.routing.hidden.has(e.seq) && !TIMELINE_HIDDEN_KINDS.has(e.kind) && !duplicate(e, o.scope)),
    o.filter
  ) as readonly TimelineEntry[]
  const levels = classifyEvents(o.entries) // 「是否已解决」可能取决于没显示的后续事件

  const homes = new Map<string, TimelineEntry[]>()
  const loose: TimelineEntry[] = []
  for (const e of shown) {
    if (!o.grouped || e.home === undefined) loose.push(e)
    else homes.set(e.home, [...(homes.get(e.home) ?? []), e])
  }
  const settled = (e: TimelineCursor): boolean => o.frozenAt === undefined || compareEntries(e, o.frozenAt) <= 0
  const arranged = o.grouped ? arrangeConversations(loose, responsesByInput([...o.entries], o.routing), settled) : { ordered: loose, grouped: new Set<number>(), followUps: new Set<number>(), at: undefined }
  type Unit = { at: TimelineCursor; e?: TimelineEntry; group?: ObjectGroup }
  const singles = arranged.ordered.map((e): Unit => ({ at: (arranged.at ? loose[arranged.at.get(e.seq) ?? 0] : e) as TimelineCursor, e: e as TimelineEntry }))
  const groups = [...homes].map(([object, all]): Unit => {
    const old = all.filter(settled)
    const base = old.length > 0 ? old : all
    const start = o.starts.get(object) ?? (base.at(-GROUP_RECENT) ?? (base[0] as TimelineEntry))
    const events = all.filter((e) => compareEntries(e, start) >= 0 || o.waiting(e))
    return { at: base.at(-1) as TimelineEntry, group: { type: 'object', object, events, hidden: Math.max(0, (o.counts[object] ?? all.length) - events.length), start: { ts: start.ts, seq: start.seq } } }
  })
  const units = (groups.length === 0 ? singles : mergeSorted(singles, groups)).filter((u) => inRange(u.at))

  // 讨论详情里「更新了主题」始终单独一行，带「查看改动」（TK-570）
  const topicLine = (e: TimelineEntry): boolean => o.scope !== undefined && e.topicUpdate === true
  const alone = standsAlone(loose, (e) => o.pinned(e as TimelineEntry) || topicLine(e as TimelineEntry) || arranged.grouped.has(e.seq))
  const items: LayoutItem[] = []
  let run: TimelineEntry[] = []
  const flush = (): void => {
    if (run.length > 0) items.push(foldEvents(run, levels))
    run = []
  }
  for (const { e, group } of units) {
    if (group) {
      flush()
      items.push(group)
    } else if (!e) continue
    else if (alone(e)) {
      flush()
      items.push({ type: 'event', event: e })
    } else run.push(e)
  }
  flush()
  return { items, grouped: arranged.grouped, followUps: arranged.followUps }
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 角落里的所属对象标签：不含面板自己的（scope），也不含用户用 @ 选中、正文里已显示 @ 的（手打的、agent 写的 @编号 照样带标签）。 */
export function cornerObjects(e: TimelineEntry, scope: string | undefined): string[] {
  const text = e.actor === 'user' ? shownText(e) : ''
  return (e.objects ?? [])
    .filter((o) => o.object !== scope && !(o.role === 'mention' && new RegExp(`@${escaped(o.object)}(?!\\d)`, 'i').test(text)))
    .map((o) => o.object)
}

/** 显示的正文：在主入口用 @ 选中对象发的，发送时 @ 不在正文里，补在前面。 */
export function shownText(e: TimelineEntry): string {
  const body = entryBody(e)
  const at = e.viaMention && e.targetRef !== undefined ? `@${e.targetRef}` : undefined
  return at === undefined || new RegExp(`${escaped(at)}(?!\\d)`, 'i').test(body) ? body : `${at} ${body}`
}
