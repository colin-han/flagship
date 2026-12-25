/** 用剧本数据拼出时间线：主进程里由数据库读取，演示里一次给全。 */
import { parseDiscussionBody, parseEntryTime, parseForm } from '@flagship/board-core'
import { compareEntries, type TimelineEntry, type TimelinePage, type TimelineQuery } from '@shared/timeline'
import type { DemoWorld } from './state'

const MESSAGES = new Set(['user_input', 'message_to_user', 'post_to_user'])
/** 讨论记录没有事件编号，排在事件编号之后，互不重复即可 */
const RECORD_BASE = 100_000
const RECORDS_PER_DISCUSSION = 1000

export function demoEntries(world: Pick<DemoWorld, 'events' | 'discussions'>): TimelineEntry[] {
  const records = world.discussions.flatMap((d, i) =>
    (parseDiscussionBody(d.body)?.entries ?? []).map((r, n): TimelineEntry => ({
      seq: RECORD_BASE + i * RECORDS_PER_DISCUSSION + n,
      ts: (parseEntryTime(r.at) ?? new Date(d.createdAt)).toISOString(),
      actor: r.author,
      kind: 'discussion_replied',
      ref: d.id,
      text: r.body,
      body: r.body,
      message: true,
      objects: [{ object: d.id, role: 'posted', no: n + 1 }],
      home: d.id,
      ...(n === 0 && parseForm(r.body) && world.events.some((e) => e.kind === 'question_to_user' && e.ref === d.id) ? { inCard: true } : {})
    }))
  )
  const events = world.events
    .filter((e) => e.kind !== 'discussion_replied' || !world.discussions.some((d) => d.id === e.ref)) // 内容已经由讨论记录给出
    .map((e): TimelineEntry => ({
      ...e,
      ...(MESSAGES.has(e.kind) ? { message: true } : {}),
      ...(e.ref ? { objects: [{ object: e.ref, role: 'about' }] } : {}),
      ...(e.kind === 'question_to_user' && e.ref ? { home: e.ref } : {})
    }))
  return [...events, ...records].sort(compareEntries)
}

export function demoPage(world: Pick<DemoWorld, 'events' | 'discussions'>, q: TimelineQuery): TimelinePage {
  const all = demoEntries(world)
  const has = (e: TimelineEntry, object: string): boolean => e.objects?.some((o) => o.object === object) === true
  const entries = all.filter((e) => (q.of === undefined || has(e, q.of) || (!e.message && q.eventsOf?.some((o) => has(e, o)) === true)) && (q.where?.object === undefined || has(e, q.where.object)))
  const counts: Record<string, number> = {}
  for (const e of entries) if (e.home !== undefined && !e.inCard) counts[e.home] = (counts[e.home] ?? 0) + 1
  return { entries, more: false, counts, upTo: 0 }
}
