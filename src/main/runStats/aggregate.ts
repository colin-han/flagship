/** 运行状态的聚合（TK-558）：纯函数。休眠扣除、分桶、分位数、忙碌区间、任务流转。 */
import { eventAction } from '../../shared/eventAction'
import { taskFlowStep } from '../../shared/taskFlow'
import type { FlagshipEvent } from '../../shared/types'
import type { BusyBucket, BusyTurn, DurationSummary, FlowStats, LatencyStats, NoReplyReason, RunStatsQuery, StatGranularity, StatItem, StatMessage } from '../../shared/runStats'

export type Interval = readonly [start: number, end: number]

const HOUR = 3_600_000
/** 没有结束记录的忙碌区间最多算这么久（app 中途退出等） */
export const MAX_TURN_MS = 3 * HOUR

/** 合并重叠区间（按起点排序）。 */
export function mergeIntervals(list: readonly Interval[]): Interval[] {
  const out: Array<[number, number]> = []
  for (const [s, e] of [...list].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else out.push([s, e])
  }
  return out
}

/** [start, end] 与区间集合（已合并）的重叠时长。 */
export function overlap(start: number, end: number, intervals: readonly Interval[]): number {
  let sum = 0
  for (const [s, e] of intervals) {
    if (s >= end) break
    sum += Math.max(0, Math.min(e, end) - Math.max(s, start))
  }
  return sum
}

/** 休眠区间：由唤醒后写的时间线事件反推（各项目各记一条，合并去重）。 */
export function sleepIntervals(events: readonly FlagshipEvent[]): Interval[] {
  return events.flatMap((e) => {
    const a = e.kind === 'session_status' ? eventAction(e) : undefined
    if (a?.type !== 'sleep') return []
    const end = Date.parse(e.ts)
    return [[end - a.minutes * 60_000, end] as const]
  })
}

export function duration(from: number, to: number, sleep: readonly Interval[]): number {
  return Math.max(0, to - from - overlap(from, to, sleep))
}

export function summarize(values: readonly number[]): DurationSummary {
  if (values.length === 0) return { count: 0, avgMs: null, medianMs: null, p90Ms: null }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] as number
  return { count: sorted.length, avgMs: sorted.reduce((a, b) => a + b, 0) / sorted.length, medianMs: at(0.5), p90Ms: at(0.9) }
}

const pad = (n: number): string => String(n).padStart(2, '0')

export function bucketOf(t: number, granularity: StatGranularity): string {
  const d = new Date(t)
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return granularity === 'day' ? day : `${day} ${pad(d.getHours())}:00`
}

/** 范围内的桶起点（本地时间），从旧到新；按本地日历推进，跨夏令时也不错位。 */
export function bucketStarts(now: number, days: number, granularity: StatGranularity): number[] {
  const end = new Date(now)
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (days - 1))
  const out: number[] = []
  for (const d = start; d.getTime() <= now; ) {
    out.push(d.getTime())
    if (granularity === 'day') d.setDate(d.getDate() + 1)
    else d.setTime(d.getTime() + HOUR)
  }
  return out
}

export interface LatencyInput {
  messages: readonly StatMessage[]
  sleep: readonly Interval[]
  now: number
  query: Pick<RunStatsQuery, 'days' | 'granularity' | 'excludeInferred' | 'deductSleep'>
  /** 某项目 Architect 的忙碌区间（送达时是否正忙） */
  architectBusy?: (project: string) => { since?: number; intervals: readonly Interval[] }
}

export function latencyStats({ messages, sleep, now, query, architectBusy }: LatencyInput): LatencyStats {
  const starts = bucketStarts(now, query.days, query.granularity)
  const from = starts[0] ?? now
  const cut = query.deductSleep ? sleep : []
  const inRange = messages.filter((m) => m.sentAt >= from && m.sentAt <= now)
  const answered = inRange.filter((m) => m.repliedAt !== undefined)
  const counted = query.excludeInferred ? answered.filter((m) => !m.inferred) : answered
  const msOf = (m: StatMessage): number => duration(m.sentAt, m.repliedAt ?? now, cut)
  const item = (m: StatMessage): StatItem => ({ project: m.project, source: m.source, ref: m.ref, preview: m.preview, sentAt: m.sentAt, ms: msOf(m), inferred: m.inferred })

  const results = inRange.filter((m) => m.resultAt !== undefined && !(query.excludeInferred && m.resultInferred))
  const resultMs = (m: StatMessage): number => duration(m.sentAt, m.resultAt ?? now, cut)

  const acc = new Map<string, { count: number; values: number[]; results: number[] }>()
  for (const t of starts) acc.set(bucketOf(t, query.granularity), { count: 0, values: [], results: [] })
  for (const m of inRange) {
    const b = acc.get(bucketOf(m.sentAt, query.granularity))
    if (b) b.count++
  }
  for (const m of counted) acc.get(bucketOf(m.sentAt, query.granularity))?.values.push(msOf(m))
  for (const m of results) acc.get(bucketOf(m.sentAt, query.granularity))?.results.push(resultMs(m))
  const mean = (v: number[]): number | null => (v.length ? v.reduce((x, y) => x + y, 0) / v.length : null)

  const noReply: Record<NoReplyReason, number> = { closed: 0, form: 0, expired: 0 }
  for (const m of inRange) if (m.repliedAt === undefined && m.noReply) noReply[m.noReply]++

  const deliver: number[] = []
  const respond: number[] = []
  let busy = 0
  let known = 0
  for (const m of inRange) {
    if (m.deliveredAt === undefined) continue
    deliver.push(duration(m.sentAt, m.deliveredAt, cut))
    if (m.repliedAt !== undefined && m.repliedAt >= m.deliveredAt && counted.includes(m)) respond.push(duration(m.deliveredAt, m.repliedAt, cut))
    const a = architectBusy?.(m.project)
    if (a?.since !== undefined && m.deliveredAt >= a.since) {
      known++
      const at = m.deliveredAt
      if (a.intervals.some(([s, e]) => s < at && at < e)) busy++
    }
  }

  return {
    total: summarize(counted.map(msOf)),
    result: summarize(results.map(resultMs)),
    pending: inRange
      .filter((m) => m.repliedAt !== undefined && m.resultAt === undefined && !m.noResult)
      .map((m) => ({ ...item(m), ms: duration(m.sentAt, now, cut) }))
      .sort((a, b) => a.sentAt - b.sentAt),
    buckets: [...acc].map(([bucket, b]) => ({ bucket, count: b.count, answered: b.values.length, avgMs: mean(b.values), resultAvgMs: mean(b.results) })),
    messages: inRange.length,
    inferredCount: answered.filter((m) => m.inferred).length,
    answeredCount: answered.length,
    unanswered: inRange
      .filter((m) => m.repliedAt === undefined && !m.noReply)
      .map(item)
      .sort((a, b) => a.sentAt - b.sentAt),
    noReply,
    slowest: counted
      .map(item)
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 10),
    deliver: summarize(deliver),
    respond: summarize(respond),
    busyAtDelivery: { busy, known }
  }
}

// ---- 忙碌 ----

/** 忙闲记录：会话状态变为 / 离开 busy；`start` 是 app 启动标记（之前没闭合的区间在此丢弃）。 */
export type BusyRecord = { at: number; session: string; busy: boolean } | { at: number; start: true; version?: string }

export function busyIntervals(records: readonly BusyRecord[], now: number): Map<string, Interval[]> {
  const out = new Map<string, Interval[]>()
  const open = new Map<string, number>()
  const close = (session: string, start: number, end: number): void => void out.set(session, [...(out.get(session) ?? []), [start, Math.min(end, start + MAX_TURN_MS)]])
  let last = 0
  for (const r of records) {
    if ('start' in r) {
      // app 重启：没闭合的只算到重启前最后一条记录
      for (const [s, t] of open) if (last > t) close(s, t, last)
      open.clear()
    } else if (r.busy) {
      if (!open.has(r.session)) open.set(r.session, r.at)
    } else {
      const t = open.get(r.session)
      if (t !== undefined) close(r.session, t, r.at)
      open.delete(r.session)
    }
    last = r.at
  }
  for (const [s, t] of open) close(s, t, now)
  return out
}

/** 每个桶的忙碌占比；`since` 之前没有记录 → null。只按记录开始之后的那部分时长计算。 */
export function busyBuckets(starts: readonly number[], now: number, granularity: StatGranularity, sessions: ReadonlyArray<{ since?: number; intervals: readonly Interval[] }>, sleep: readonly Interval[]): BusyBucket[] {
  return starts.map((start, i) => {
    const next = starts[i + 1] ?? now
    let busy = 0
    let total = 0
    for (const s of sessions) {
      if (s.since === undefined) continue
      const from = Math.max(start, s.since)
      if (from >= next) continue
      total += duration(from, next, sleep)
      for (const [a, b] of s.intervals) {
        const lo = Math.max(a, from)
        const hi = Math.min(b, next)
        if (hi > lo) busy += duration(lo, hi, sleep)
      }
    }
    return { bucket: bucketOf(start, granularity), ratio: total > 0 ? Math.min(1, busy / total) : null }
  })
}

/** 最长的几轮，附上这一轮里该会话经手的任务 / 讨论与收到的消息。 */
export function longestTurns(project: string, session: string, intervals: readonly Interval[], events: readonly FlagshipEvent[], delivered: ReadonlyArray<{ at: number; key: string; session: string }>, from: number, sleep: readonly Interval[]): BusyTurn[] {
  return intervals
    .filter(([s]) => s >= from)
    .map(([s, e]) => ({ s, e, ms: duration(s, e, sleep) }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 10)
    .map(({ s, e, ms }) => {
      const handled = new Set<string>()
      for (const d of delivered) {
        if (d.session !== session || d.at < s - 5_000 || d.at > e) continue
        const key = /^input:(\d+)$/.exec(d.key)
        if (key) handled.add(`消息 #${key[1]}`)
        const ref = /:((?:D|TK)-\d+)/.exec(d.key)?.[1]
        if (ref) handled.add(ref)
      }
      for (const ev of events) {
        if (ev.actor !== session || !ev.ref || !/^(D|TK)-\d+$/.test(ev.ref)) continue
        const t = Date.parse(ev.ts)
        if (t >= s && t <= e) handled.add(ev.ref)
      }
      return { project, session, startAt: s, ms, handled: [...handled].slice(0, 8) }
    })
}

// ---- 任务流转 ----


export interface FlowDurations {
  waitDispatch: number[]
  execute: number[]
  waitMerge: number[]
  merged: number
  rejected: number
}

/** 按时间范围内结束的阶段统计：等派单（进入 todo → 派出）、执行（派出 → 请求合并）、等合并（请求合并 → 结果）。 */
export function flowDurations(events: readonly FlagshipEvent[], from: number, sleep: readonly Interval[]): FlowDurations {
  const out: FlowDurations = { waitDispatch: [], execute: [], waitMerge: [], merged: 0, rejected: 0 }
  const todo = new Map<string, number>()
  const running = new Map<string, number>()
  const review = new Map<string, number>()
  const push = (list: number[], start: number | undefined, end: number): void => {
    if (start !== undefined && end >= from) list.push(duration(start, end, sleep))
  }
  for (const e of events) {
    if (!e.ref?.startsWith('TK-')) continue
    const id = e.ref
    const t = Date.parse(e.ts)
    const step = taskFlowStep(e)
    // 派出（派单或确认接受）都算「开始派出」，之后才是执行
    const dispatched = step?.kind === 'dispatch' || step?.kind === 'claim'
    if (e.kind === 'task_created') todo.set(id, t)
    else if (e.kind === 'merge_requested') {
      push(out.execute, running.get(id), t)
      running.delete(id)
      review.set(id, t)
    } else if (e.kind === 'merge_result') {
      push(out.waitMerge, review.get(id), t)
      review.delete(id)
      if (t >= from) {
        const a = eventAction(e)
        if (a?.type === 'merge') out[a.result]++
      }
    } else if (e.kind === 'task_updated') {
      const status = step?.kind === 'status' ? step.to : undefined
      if (dispatched && !running.has(id)) {
        push(out.waitDispatch, todo.get(id), t)
        todo.delete(id)
        running.set(id, t)
      } else if (status === 'todo') {
        todo.set(id, t)
        running.delete(id)
      } else if (status === 'in_progress' && !running.has(id)) running.set(id, t)
      else if (status === 'blocked' || status === 'cancelled' || status === 'done') {
        todo.delete(id)
        running.delete(id)
      } else if (step?.kind === 'reclaim') {
        running.delete(id)
        todo.set(id, t)
      }
    }
  }
  return out
}

export function flowStats(list: readonly FlowDurations[]): FlowStats {
  return {
    waitDispatch: summarize(list.flatMap((f) => f.waitDispatch)),
    execute: summarize(list.flatMap((f) => f.execute)),
    waitMerge: summarize(list.flatMap((f) => f.waitMerge)),
    merged: list.reduce((a, f) => a + f.merged, 0),
    rejected: list.reduce((a, f) => a + f.rejected, 0)
  }
}
