import type { EventKind, FlagshipEvent } from '@shared/types'
import type { TimelineItem } from './timelineGroups'

/**
 * 主入口时间线的检索与分页（TK-212，D1）：搜索、按会话 / 事件类型过滤、跳到未读、分页窗口。
 * 全部是纯函数，作用在 store 里的全量事件上（不受分页影响）；渲染只取最近一段（{@link windowItems}）。
 */

/** 过滤用的事件类型分组。 */
export const EVENT_CATEGORIES = ['user', 'report', 'task', 'discussion', 'merge', 'session', 'alert', 'other'] as const
export type EventCategory = (typeof EVENT_CATEGORIES)[number]

export const CATEGORY_LABEL: Record<EventCategory, string> = {
  user: '用户消息',
  report: '对用户的汇报',
  task: '任务',
  discussion: '讨论',
  merge: '合并',
  session: '会话状态',
  alert: '告警',
  other: '其他'
}

const KIND_CATEGORY: Partial<Record<EventKind, EventCategory>> = {
  user_input: 'user',
  input_resent: 'user',
  input_moved: 'user',
  post_to_user: 'report',
  message_to_user: 'report',
  question_to_user: 'report',
  task_created: 'task',
  task_updated: 'task',
  task_commented: 'task',
  task_review: 'task',
  task_nudged: 'task',
  task_stall_escalated: 'alert',
  discussion_created: 'discussion',
  discussion_replied: 'discussion',
  discussion_status: 'discussion',
  discussion_pin: 'discussion',
  merge_requested: 'merge',
  merge_result: 'merge',
  stress_check: 'merge',
  session_started: 'session',
  session_status: 'session',
  session_restart: 'session',
  login: 'session',
  intervention: 'session',
  routed: 'session',
  agent_message: 'session',
  error: 'alert',
  notice: 'alert',
  session_env_mismatch: 'alert'
}

export function categoryOf(kind: EventKind): EventCategory {
  return KIND_CATEGORY[kind] ?? 'other'
}

export interface TimelineFilter {
  /** 只看这些会话（actor）；空 = 不限 */
  actors: ReadonlySet<string>
  /** 只看这些类型分组；空 = 不限 */
  categories: ReadonlySet<EventCategory>
}

export const EMPTY_FILTER: TimelineFilter = { actors: new Set(), categories: new Set() }

export function isFilterActive(f: TimelineFilter): boolean {
  return f.actors.size > 0 || f.categories.size > 0
}

/** 按会话与类型过滤（两者同时选时取交集）；不修改入参，未过滤时原样返回。 */
export function filterEvents(events: readonly FlagshipEvent[], f: TimelineFilter): readonly FlagshipEvent[] {
  if (!isFilterActive(f)) return events
  return events.filter((e) => (f.actors.size === 0 || f.actors.has(e.actor)) && (f.categories.size === 0 || f.categories.has(categoryOf(e.kind))))
}

/** 时间线里出现过的会话（actor），按出现次数降序、同次数按名称排序；过滤下拉框用。 */
export function actorsOf(events: readonly FlagshipEvent[]): string[] {
  const n = new Map<string, number>()
  for (const e of events) n.set(e.actor, (n.get(e.actor) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([a]) => a)
}

/** 参与搜索的事件：用户消息、对用户的汇报 / 提问、讨论与任务（含合并）事件。 */
const SEARCHABLE: ReadonlySet<EventCategory> = new Set<EventCategory>(['user', 'report', 'task', 'discussion', 'merge'])

export function isSearchable(e: FlagshipEvent): boolean {
  return SEARCHABLE.has(categoryOf(e.kind))
}

/** 规整搜索词：去首尾空白、按空白拆成多个词（全部命中才算，不区分大小写）。 */
export function searchTerms(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t !== '')
}

/** 搜索命中的事件 seq（按时间升序）。匹配正文与引用编号（如 TK-12、D-3）；没有搜索词返回空。 */
export function searchEvents(events: readonly FlagshipEvent[], query: string): number[] {
  const terms = searchTerms(query)
  if (terms.length === 0) return []
  const out: number[] = []
  for (const e of events) {
    if (!isSearchable(e)) continue
    const hay = (e.ref ? `${e.text}\n${e.ref}` : e.text).toLowerCase()
    if (terms.every((t) => hay.includes(t))) out.push(e.seq)
  }
  return out
}

/** 在命中列表里前进 / 后退一条（循环）；当前不在列表里时，前进取第一条、后退取最后一条。返回下标，列表为空返回 -1。 */
export function stepHit(hits: readonly number[], current: number, dir: 1 | -1): number {
  if (hits.length === 0) return -1
  if (current < 0 || current >= hits.length) return dir === 1 ? 0 : hits.length - 1
  return (current + dir + hits.length) % hits.length
}

/** 把文本切成普通段与命中段（高亮用），不区分大小写；没有搜索词时整段返回。 */
export function highlightParts(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const terms = searchTerms(query)
  if (terms.length === 0 || text === '') return [{ text, hit: false }]
  const lower = text.toLowerCase()
  const marks = new Array<boolean>(text.length).fill(false)
  for (const t of terms) {
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + t.length)) marks.fill(true, i, i + t.length)
  }
  const out: Array<{ text: string; hit: boolean }> = []
  let start = 0
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || marks[i] !== marks[start]) {
      out.push({ text: text.slice(start, i), hit: marks[start] })
      start = i
    }
  }
  return out
}

/** 首屏 / 每次往上加载的条目数（条目 = 一条展开事件或一个折叠组）。 */
export const PAGE_SIZE = 200

/** 只渲染最后 limit 个条目：返回可见条目与被截掉的条目数。渲染量与事件总数无关。 */
export function windowItems(items: readonly TimelineItem[], limit: number): { visible: readonly TimelineItem[]; hiddenBefore: number } {
  const n = Math.max(0, Math.min(items.length, limit))
  return { visible: items.slice(items.length - n), hiddenBefore: items.length - n }
}

/** 包含某个事件的条目下标（展开事件本身，或含它的折叠组）；找不到返回 -1。 */
export function itemIndexOfSeq(items: readonly TimelineItem[], seq: number): number {
  return items.findIndex((it) => (it.type === 'event' ? it.event.seq === seq : it.events.some((e) => e.seq === seq)))
}

/** 让某个下标进入可见窗口所需的 limit（按 PAGE_SIZE 向上取整，至少保持当前 limit）。 */
export function limitToInclude(total: number, index: number, limit: number, page = PAGE_SIZE): number {
  if (index < 0) return limit
  const need = total - index
  if (need <= limit) return limit
  return Math.ceil(need / page) * page
}

/** 计入"新消息"的事件：别人发来的（用户自己的输入不算新消息）。 */
function countsAsNew(e: FlagshipEvent): boolean {
  return e.kind !== 'user_input' && e.kind !== 'routed'
}

/**
 * 上次看到的位置之后的新消息：条数与第一条的 seq。lastSeen 未记录（首次打开）时不算未读。
 * 只统计 visible 里的事件（时间线隐藏的事件不算）。
 */
export function unreadSince(events: readonly FlagshipEvent[], lastSeen: number | undefined): { count: number; firstSeq?: number } {
  if (lastSeen === undefined) return { count: 0 }
  let count = 0
  let firstSeq: number | undefined
  for (const e of events) {
    if (e.seq <= lastSeen || !countsAsNew(e)) continue
    count++
    firstSeq ??= e.seq
  }
  return firstSeq === undefined ? { count } : { count, firstSeq }
}

const LAST_SEEN_KEY = 'flagship:timeline:lastSeen:'

/** 读按项目记住的"上次看到的事件 seq"（localStorage，读不到返回 undefined）。 */
export function loadLastSeen(storage: Pick<Storage, 'getItem'> | undefined, slug: string): number | undefined {
  try {
    const raw = storage?.getItem(LAST_SEEN_KEY + slug)
    const n = raw == null ? NaN : Number(raw)
    return Number.isInteger(n) && n >= 0 ? n : undefined
  } catch {
    return undefined
  }
}

/** 记下"上次看到的事件 seq"：只前进不后退。 */
export function saveLastSeen(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, slug: string, seq: number): void {
  try {
    const prev = loadLastSeen(storage, slug)
    if (prev !== undefined && prev >= seq) return
    storage?.setItem(LAST_SEEN_KEY + slug, String(seq))
  } catch {
    // 存储不可用：下次只是没有未读提示
  }
}
