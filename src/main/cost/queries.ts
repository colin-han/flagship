import type {
  CostAgentRow,
  CostByTask,
  CostCategory,
  CostProjectRow,
  CostRange,
  CostRealtime,
  CostRealtimeQuery,
  CostRealtimeRecent,
  CostSummary,
  CostTaskRow,
  CostTimeline,
  CostTimelineQuery,
  CostTimelineSeries,
  CostTotals,
  Currency,
  CostProvider,
  ModelPrice
} from '../../shared/cost'
import { providerOf, REALTIME_BUCKET_MS, REALTIME_RANGE_MS } from '../../shared/cost'
import type { MinuteRow } from './minuteStore'
import { buildAttributor } from './attribution'
import { addTo, costOf, currencyOf, effectivePrice, emptyTotals, priceOf, totalTokens } from './pricing'
import type { UsageRecord } from './transcriptReader'

/** 查询用的项目快照（由 CostService 从配置 / 事件 / 看板组装）。 */
export interface CostProjectData {
  slug: string
  name: string
  records: readonly UsageRecord[]
  events: Parameters<typeof buildAttributor>[0]['events']
  /** 会话名 → { role, group }（含历次会话名无法对应的，对应不上的记录归为"(未知)"） */
  sessions: ReadonlyMap<string, { role: string; group: 'infra' | 'worker' }>
  tasks: ReadonlyMap<string, { title: string; status: string }>
}

const inRange = (t: number, range: CostRange): boolean => {
  const from = range.from ? Date.parse(range.from) : -Infinity
  const to = range.to ? Date.parse(range.to) : Infinity
  return t >= from && t < to
}

interface Priced {
  rec: UsageRecord
  role: string
  group: 'infra' | 'worker'
  session: string
  tokens: { input: number; output: number; cacheWrite: number; cacheRead: number }
  cost: number | undefined
  currency: Currency
  provider: CostProvider
}

function priced(p: CostProjectData, range: CostRange, prices: Readonly<Record<string, ModelPrice>> | undefined): Priced[] {
  const out: Priced[] = []
  for (const rec of p.records) {
    if (!inRange(rec.t, range)) continue
    const info = p.sessions.get(rec.n)
    const tokens = { input: rec.i, output: rec.o, cacheWrite: rec.cw, cacheRead: rec.cr }
    const price = priceOf(rec.m, prices)
    out.push({ rec, role: info?.role ?? '(未知)', group: info?.group ?? 'worker', session: rec.n, tokens, cost: costOf(tokens, price), currency: currencyOf(price), provider: providerOf(rec.m) })
  }
  return out
}

function mergeTotals(into: CostTotals, from: CostTotals): void {
  into.messages += from.messages
  into.costUsd += from.costUsd
  into.costCny += from.costCny
  for (const [k, v] of Object.entries(from.providers) as Array<[CostProvider, NonNullable<CostTotals['providers'][CostProvider]>]>) {
    const cur = (into.providers[k] ??= { messages: 0, costUsd: 0, costCny: 0 })
    cur.messages += v.messages
    cur.costUsd += v.costUsd
    cur.costCny += v.costCny
  }
  into.unpricedMessages += from.unpricedMessages
  for (const k of ['input', 'output', 'cacheWrite', 'cacheRead'] as const) into.tokens[k] += from.tokens[k]
}

/** 按项目 → agent（角色）汇总。 */
export function costSummary(projects: readonly CostProjectData[], range: CostRange, prices?: Readonly<Record<string, ModelPrice>>): CostSummary {
  const totals = emptyTotals()
  const rows: CostProjectRow[] = projects.map((p) => {
    const row: CostProjectRow = { slug: p.slug, name: p.name, totals: emptyTotals(), agents: [] }
    const byRole = new Map<string, CostAgentRow>()
    for (const m of priced(p, range, prices)) {
      let a = byRole.get(m.role)
      if (!a) {
        a = { role: m.role, session: m.session, group: m.group, totals: emptyTotals() }
        byRole.set(m.role, a)
      }
      addTo(a.totals, m.tokens, m.cost, m.currency, m.provider)
      addTo(row.totals, m.tokens, m.cost, m.currency, m.provider)
    }
    row.agents = [...byRole.values()].sort((x, y) => y.totals.costUsd - x.totals.costUsd || y.totals.costCny - x.totals.costCny || totalTokens(y.totals.tokens) - totalTokens(x.totals.tokens))
    mergeTotals(totals, row.totals)
    return row
  })
  return { totals, projects: rows }
}

/** 按任务汇总（含按角色拆分），以及"调度开销 / 需求与架构 / 未归属"。 */
export function costByTask(projects: readonly CostProjectData[], range: CostRange, prices?: Readonly<Record<string, ModelPrice>>): CostByTask {
  const categories: Record<CostCategory, CostTotals> = { scheduling: emptyTotals(), architecture: emptyTotals(), unattributed: emptyTotals() }
  const tasks: CostTaskRow[] = []
  for (const p of projects) {
    const infraRoles = new Set([...p.sessions.values()].filter((v) => v.group === 'infra').map((v) => v.role))
    const attribute = buildAttributor({
      events: p.events,
      roleOf: (s) => p.sessions.get(s)?.role,
      isInfra: (r) => infraRoles.has(r)
    })
    const rows = new Map<string, CostTaskRow>()
    for (const m of priced(p, range, prices)) {
      const a = m.rec.ref !== undefined ? { kind: 'task' as const, id: m.rec.ref } : attribute(m.rec.n, m.rec.t)
      if (a.kind === 'category') {
        addTo(categories[a.category], m.tokens, m.cost, m.currency, m.provider)
        continue
      }
      let row = rows.get(a.id)
      if (!row) {
        const meta = p.tasks.get(a.id)
        row = { project: p.slug, id: a.id, title: meta?.title ?? a.id, status: meta?.status ?? 'unknown', totals: emptyTotals(), byAgent: [] }
        rows.set(a.id, row)
      }
      addTo(row.totals, m.tokens, m.cost, m.currency, m.provider)
      let agent = row.byAgent.find((x) => x.role === m.role)
      if (!agent) {
        agent = { role: m.role, totals: emptyTotals() }
        row.byAgent.push(agent)
      }
      addTo(agent.totals, m.tokens, m.cost, m.currency, m.provider)
    }
    for (const row of rows.values()) row.byAgent.sort((x, y) => y.totals.costUsd - x.totals.costUsd || y.totals.costCny - x.totals.costCny)
    tasks.push(...rows.values())
  }
  tasks.sort((x, y) => y.totals.costUsd - x.totals.costUsd || y.totals.costCny - x.totals.costCny)
  return { tasks, categories }
}

const two = (n: number): string => String(n).padStart(2, '0')

/** 本地时区的时间桶标签。 */
export function bucketOf(t: number, groupBy: 'day' | 'hour'): string {
  const d = new Date(t)
  const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
  return groupBy === 'day' ? day : `${day} ${two(d.getHours())}:00`
}

const MODULE_ROLES: ReadonlySet<string> = new Set(['triage', 'architect', 'reviewer', 'task-manager'])

/** 组件 / 角色类别：triage、architect、reviewer、task-manager；其余 worker 合计为 worker（expandWorkers 时按各 worker 名）。 */
export function moduleOf(role: string, group: 'infra' | 'worker', expandWorkers: boolean): string {
  if (MODULE_ROLES.has(role)) return role
  if (role === '(未知)') return role
  if (group === 'worker') return expandWorkers ? role : 'worker'
  return role
}

/** 时间线：每个时间桶、每个序列（总计 / 项目 / 组件 / agent）的金额与 tokens。 */
export function costTimeline(projects: readonly CostProjectData[], q: CostTimelineQuery, prices?: Readonly<Record<string, ModelPrice>>): CostTimeline {
  const bucketSet = new Set<string>()
  const series = new Map<string, { label: string; points: Map<string, { costUsd: number; costCny: number; tokens: number }> }>()
  for (const p of projects) {
    for (const m of priced(p, q.range, prices)) {
      const bucket = bucketOf(m.rec.t, q.groupBy)
      bucketSet.add(bucket)
      const [key, label] =
        q.series === 'total'
          ? ['total', '总计']
          : q.series === 'project'
            ? [p.slug, p.name]
            : q.series === 'module'
              ? ((k) => [k, k])(moduleOf(m.role, m.group, q.expandWorkers === true))
              : [`${p.slug}/${m.role}`, `${p.name} / ${m.role}`]
      let s = series.get(key)
      if (!s) {
        s = { label, points: new Map() }
        series.set(key, s)
      }
      const pt = s.points.get(bucket) ?? { costUsd: 0, costCny: 0, tokens: 0 }
      if (m.currency === 'CNY') pt.costCny += m.cost ?? 0
      else pt.costUsd += m.cost ?? 0
      pt.tokens += totalTokens(m.tokens)
      s.points.set(bucket, pt)
    }
  }
  const buckets = [...bucketSet].sort()
  const out: CostTimelineSeries[] = [...series.entries()]
    .map(([key, s]) => ({ key, label: s.label, points: buckets.filter((b) => s.points.has(b)).map((b) => ({ bucket: b, ...(s.points.get(b) as { costUsd: number; costCny: number; tokens: number }) })) }))
    .sort((a, b) => a.key.localeCompare(b.key))
  return { buckets, series: out }
}

// ---- 实时（10 分钟桶，TK-317） ----

/** 实时查询用的项目快照：分钟行 + 会话名 → 角色。 */
export interface CostRealtimeProject {
  slug: string
  name: string
  rows: readonly MinuteRow[]
  sessions: ReadonlyMap<string, { role: string }>
}

/** 本地时间对齐到整 10 分钟的桶起点（毫秒）。 */
export function tenMinuteStart(t: number): number {
  const d = new Date(t)
  d.setMinutes(Math.floor(d.getMinutes() / 10) * 10, 0, 0)
  return d.getTime()
}

/** 10 分钟桶标签（本地时区）：`YYYY-MM-DD HH:MM`。 */
export function tenMinuteLabel(t: number): string {
  const d = new Date(t)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

/**
 * 分钟行的等效金额：用当前价格表折算（所以改价格后曲线随之变化）。
 * 分档价按"每条消息"的 token 数取档，分钟行只有合计，这里用本行的平均每条消息 token 数选档（messages 为 0 当 1），再乘合计。
 */
export function minuteRowCost(r: MinuteRow, prices: Readonly<Record<string, ModelPrice>> | undefined): { cost: number | undefined; currency: Currency; tokens: number } {
  const price = priceOf(r.model, prices)
  const tokens = { input: r.input, output: r.output, cacheWrite: r.cacheWrite, cacheRead: r.cacheRead }
  const total = totalTokens(tokens)
  if (!price) return { cost: undefined, currency: 'USD', tokens: total }
  const n = Math.max(1, r.messages)
  const p = effectivePrice({ input: r.input / n, output: r.output / n, cacheWrite: r.cacheWrite / n, cacheRead: r.cacheRead / n }, price)
  const cost = (tokens.input * p.input + tokens.output * p.output + tokens.cacheWrite * p.cacheWrite + tokens.cacheRead * p.cacheRead) / 1e6
  return { cost, currency: currencyOf(price), tokens: total }
}

/** 实时曲线：最近 range 内每个 10 分钟桶（含正在进行的当前桶）、每个系列的金额与 tokens；没有消耗的桶补 0。 */
export function costRealtime(projects: readonly CostRealtimeProject[], q: CostRealtimeQuery, prices: Readonly<Record<string, ModelPrice>> | undefined, now: number): CostRealtime {
  const currentStart = tenMinuteStart(now)
  const count = Math.round(REALTIME_RANGE_MS[q.range] / REALTIME_BUCKET_MS)
  const firstStart = currentStart - (count - 1) * REALTIME_BUCKET_MS
  const labels: string[] = []
  const indexOf = new Map<number, number>()
  for (let i = 0; i < count; i++) {
    const start = firstStart + i * REALTIME_BUCKET_MS
    labels.push(tenMinuteLabel(start))
    indexOf.set(start, i)
  }
  type Acc = { label: string; usd: number[]; cny: number[]; tokens: number[] }
  const series = new Map<string, Acc>()
  const zeros = (): number[] => new Array<number>(count).fill(0)
  const tenMin: CostRealtimeRecent = { costUsd: 0, costCny: 0, tokens: 0 }
  const hour: CostRealtimeRecent = { costUsd: 0, costCny: 0, tokens: 0 }
  for (const p of projects) {
    for (const r of p.rows) {
      const t = Date.parse(r.minute)
      if (!(t <= now)) continue
      const { cost, currency, tokens } = minuteRowCost(r, prices)
      const add = (into: CostRealtimeRecent): void => {
        if (currency === 'CNY') into.costCny += cost ?? 0
        else into.costUsd += cost ?? 0
        into.tokens += tokens
      }
      if (t > now - 3_600_000) add(hour)
      if (t > now - REALTIME_BUCKET_MS) add(tenMin)
      const idx = indexOf.get(tenMinuteStart(t))
      if (idx === undefined) continue
      const role = p.sessions.get(r.agent)?.role ?? r.agent
      const [key, label] = q.series === 'total' ? ['total', '总计'] : q.series === 'project' ? [p.slug, p.name] : [`${p.slug}/${role}`, `${p.name} / ${role}`]
      let s = series.get(key)
      if (!s) {
        s = { label, usd: zeros(), cny: zeros(), tokens: zeros() }
        series.set(key, s)
      }
      if (currency === 'CNY') s.cny[idx] += cost ?? 0
      else s.usd[idx] += cost ?? 0
      s.tokens[idx] += tokens
    }
  }
  if (q.series === 'total' && !series.has('total')) series.set('total', { label: '总计', usd: zeros(), cny: zeros(), tokens: zeros() })
  const out: CostTimelineSeries[] = [...series.entries()]
    .map(([key, s]) => ({ key, label: s.label, points: labels.map((bucket, i) => ({ bucket, costUsd: s.usd[i], costCny: s.cny[i], tokens: s.tokens[i] })) }))
    .sort((a, b) => a.key.localeCompare(b.key))
  return { timeline: { buckets: labels, series: out }, currentBucket: labels[count - 1], tenMin, hour }
}
