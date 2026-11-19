import type {
  CostAgentRow,
  CostByTask,
  CostCategory,
  CostProjectRow,
  CostRange,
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
import { providerOf } from '../../shared/cost'
import { buildAttributor } from './attribution'
import { addTo, costOf, currencyOf, emptyTotals, priceOf, totalTokens } from './pricing'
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
      const a = attribute(m.rec.n, m.rec.t)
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
