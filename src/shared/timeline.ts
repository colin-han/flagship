import type { FlagshipEvent } from './types'

/**
 * 界面按需读取时间线（docs/requirements/unified-timeline.md §4、§12）：主进程只给看得到的一段，向上滚动再给更早的。
 */

export type TimelineObjectRole = 'mention' | 'posted' | 'reply' | 'origin' | 'about'

/** 时间线里的一条：原有的事件字段，加上属于哪些对象、是不是沟通消息。 */
export interface TimelineEntry extends FlagshipEvent {
  /** 沟通消息（直接显示）；没有则是进展（折叠显示） */
  message?: true
  /** 讨论记录、任务留言的正文；其余消息的正文就是 text */
  body?: string
  objects?: { object: string; role: TimelineObjectRole; no?: number }[]
  /** 在哪个对象里说的：主时间线把它放进这个对象的组 */
  home?: string
  /** 提问新建讨论时的题目：主时间线里由提问卡片显示，不另外列出 */
  inCard?: true
  /** 「更新了主题」那条自动留言 */
  topicUpdate?: true
  /** 任务留言的送达情况 */
  delivery?: string
}

/** 主入口的筛选；空数组 = 不限。 */
export interface TimelineCriteria {
  actors?: string[]
  /** 事件类型（FlagshipEvent.kind） */
  kinds?: string[]
  /** 只要不在 kinds 里的（「其他」类） */
  exceptKinds?: string[]
  object?: string
  /** 包括例行的会话状态变化（TK-635）；默认主时间线不读它们 */
  routine?: boolean
}

export interface TimelineQuery {
  /** 详情面板：只要属于它的 */
  of?: string
  /** 详情面板：另外包括这些对象的事件（讨论的关联任务），不包括它们的消息 */
  eventsOf?: string[]
  where?: TimelineCriteria
}

/** 按时间排序的位置；时间相同时再按编号。 */
export interface TimelineCursor {
  ts: string
  seq: number
}

export interface TimelinePageRequest extends TimelineQuery {
  /** 从这里往前读；没有则从最新的开始 */
  before?: TimelineCursor
  limit: number
  /** 一直读到包含这一条为止；grouped = 按对象分组显示，读到它所在的组为止 */
  until?: { seq: number; grouped: boolean }
}

export interface TimelinePage {
  /** 按时间升序。cursor 之后的是连续的一段；更早的只有与这一段有关的那些（同一段对话） */
  entries: TimelineEntry[]
  /** 这一段最早的位置；没有内容时没有 */
  cursor?: TimelineCursor
  /** 还有更早的 */
  more: boolean
  /** 主时间线：各对象一共有多少条消息，用来算「前面还有 n 条」 */
  counts: Record<string, number>
  /** 读取时最新的编号：之后用它取新增的 */
  upTo: number
}

export interface TimelineUpdate {
  /** 新增的，以及归属或送达情况有变化的 */
  entries: TimelineEntry[]
  counts: Record<string, number>
  upTo: number
  /** 新增太多，应当从头读 */
  reset?: true
}

export const compareEntries = (a: TimelineCursor, b: TimelineCursor): number => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq)

/** 显示和复制用的正文。 */
export const entryBody = (e: Pick<TimelineEntry, 'body' | 'text'>): string => e.body ?? e.text

/** 界面要在内存里保留的少数事件：右栏、memory、Roadmap 面板用，其余的按需读取。 */
export function panelEvents(events: readonly FlagshipEvent[]): FlagshipEvent[] {
  const out: FlagshipEvent[] = []
  for (const e of events) if (wantsPanelEvent(out, e)) out.push(e)
  return out
}

/** kept 是已经保留的，按时间升序；Roadmap 消息之后，architect 的第一条回复也要留。 */
export function wantsPanelEvent(kept: readonly FlagshipEvent[], e: FlagshipEvent): boolean {
  if (e.kind === 'discussion_status' || e.kind === 'memory_updated') return true
  if (e.kind === 'user_input') return e.targetRef !== undefined && /^(?:Roadmap|P-\d+)$/.test(e.targetRef)
  if (e.kind !== 'message_to_user' || !e.actor.endsWith('-architect')) return false
  return kept.findLast((x) => x.kind === 'user_input' || x.kind === 'message_to_user')?.kind === 'user_input'
}
