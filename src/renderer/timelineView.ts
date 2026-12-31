import type { EventKind, FlagshipEvent } from '@shared/types'
import { TIMELINE_HIDDEN_KINDS } from '@shared/misroute'
import type { TimelineCriteria, TimelineEntry } from '@shared/timeline'

/**
 * 主入口时间线的检索（TK-212，D1）：搜索词高亮、按会话 / 事件类型 / 所属对象过滤、记住看到哪里。
 * 过滤和搜索先由主进程按条件读取（{@link criteriaOf}、{@link searchCriteria}），界面再用 {@link filterEvents} 决定显示哪些。
 */

/** 过滤用的事件类型分组。 */
export const EVENT_CATEGORIES = ['user', 'report', 'task', 'discussion', 'merge', 'session', 'alert', 'other'] as const
export type EventCategory = (typeof EVENT_CATEGORIES)[number]

export const CATEGORY_LABEL: Record<EventCategory, string> = {
  user: '用户消息',
  report: '对用户的汇报',
  task: '任务',
  discussion: '话题',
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
  full_test: 'merge',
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
  /** 只看属于这个对象的 */
  object?: string
  /** 同时显示例行的会话状态变化；类型里选了「会话状态」时也显示 */
  routine?: boolean
}

export const EMPTY_FILTER: TimelineFilter = { actors: new Set(), categories: new Set() }

export function isFilterActive(f: TimelineFilter): boolean {
  return f.actors.size > 0 || f.categories.size > 0 || f.object !== undefined || f.routine === true
}

/** 按会话、类型、所属对象过滤（同时选时取交集）；不修改入参，未过滤时原样返回。 */
export function filterEvents(events: readonly FlagshipEvent[], f: TimelineFilter): readonly FlagshipEvent[] {
  if (!isFilterActive(f)) return events
  return events.filter((e) => (f.actors.size === 0 || f.actors.has(e.actor)) && (f.categories.size === 0 || f.categories.has(categoryOf(e.kind))) && (f.object === undefined || (e as TimelineEntry).objects?.some((o) => o.object === f.object) === true))
}

const KINDS = Object.entries(KIND_CATEGORY) as [EventKind, EventCategory][]
const kindsIn = (cats: ReadonlySet<EventCategory>): string[] => KINDS.filter(([, c]) => cats.has(c)).map(([k]) => k)

/** 过滤条件 → 主进程的读取条件。没有归类的事件类型都算「其他」。 */
export function criteriaOf(f: TimelineFilter): TimelineCriteria {
  return {
    ...(f.actors.size > 0 ? { actors: [...f.actors].sort() } : {}),
    ...(f.categories.size > 0 ? { kinds: kindsIn(f.categories), ...(f.categories.has('other') ? { exceptKinds: KINDS.map(([k]) => k) } : {}) } : {}),
    ...(f.object !== undefined ? { object: f.object } : {}),
    ...(f.routine || f.categories.has('session') ? { routine: true } : {})
  }
}

/** 参与搜索的：用户消息、对用户的汇报 / 提问、话题与任务（含合并）。 */
const SEARCHABLE: ReadonlySet<EventCategory> = new Set<EventCategory>(['user', 'report', 'task', 'discussion', 'merge'])

/** 在当前过滤条件下搜索时的读取条件；没有可搜的类型时返回 undefined。 */
export function searchCriteria(f: TimelineFilter): TimelineCriteria | undefined {
  const cats = f.categories.size === 0 ? SEARCHABLE : new Set([...f.categories].filter((c) => SEARCHABLE.has(c)))
  if (cats.size === 0) return undefined
  return { ...criteriaOf({ ...f, categories: new Set() }), kinds: kindsIn(cats).filter((k) => !TIMELINE_HIDDEN_KINDS.has(k)) }
}

/** 规整搜索词：去首尾空白、按空白拆成多个词（全部命中才算，不区分大小写）。 */
export function searchTerms(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t !== '')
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
