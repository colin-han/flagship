import type { CostAgentRow, CostByTask, CostCategory, CostProvider, CostRange, CostRealtimeRange, CostRealtimeSeries, CostSummary, CostTaskRow, CostTimeline, CostTimelineSeries, CostTotals, TokenCounts } from '@shared/cost'

// ---- 时间范围 ----

export type RangePreset = 'today' | '7d' | '30d' | 'all' | 'custom'
export const RANGE_LABEL: Record<RangePreset, string> = { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部', custom: '自定义' }

const startOfDay = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate())
const addDays = (d: Date, n: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)

/** YYYY-MM-DD（本地）→ 该日 0 点；非法返回 undefined。 */
export function parseDay(s: string | undefined): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? '')
  if (!m) return undefined
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Number.isNaN(d.getTime()) ? undefined : d
}

/** 预设 / 自定义 → 查询用的 ISO 范围（含 from、不含 to）。自定义的结束日包含当天。 */
export function rangeOf(preset: RangePreset, now: Date, custom: { from?: string; to?: string } = {}): CostRange {
  if (preset === 'all') return {}
  if (preset === 'today') return { from: startOfDay(now).toISOString() }
  if (preset === '7d') return { from: addDays(startOfDay(now), -6).toISOString() }
  if (preset === '30d') return { from: addDays(startOfDay(now), -29).toISOString() }
  const from = parseDay(custom.from)
  const to = parseDay(custom.to)
  return { ...(from ? { from: from.toISOString() } : {}), ...(to ? { to: addDays(to, 1).toISOString() } : {}) }
}

/** 今天按小时，其余按天。 */
export const groupByOf = (preset: RangePreset): 'day' | 'hour' => (preset === 'today' ? 'hour' : 'day')

/** 自定义范围的问题；合法返回 null。 */
export function customRangeProblem(c: { from?: string; to?: string }): string | null {
  if (c.from && !parseDay(c.from)) return '开始日期不合法'
  if (c.to && !parseDay(c.to)) return '结束日期不合法'
  const f = parseDay(c.from)
  const t = parseDay(c.to)
  if (f && t && f.getTime() > t.getTime()) return '开始日期不能晚于结束日期'
  return null
}

// ---- 汇总 ----

export const emptyTokens = (): TokenCounts => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 })
export const emptyTotals = (): CostTotals => ({ messages: 0, tokens: emptyTokens(), costUsd: 0, costCny: 0, providers: {}, unpricedMessages: 0 })

export function sumTotals(list: readonly CostTotals[]): CostTotals {
  const out = emptyTotals()
  for (const t of list) {
    out.messages += t.messages
    out.costUsd += t.costUsd
    out.costCny += t.costCny
    for (const [k, v] of Object.entries(t.providers) as Array<[CostProvider, NonNullable<CostTotals['providers'][CostProvider]>]>) {
      const cur = (out.providers[k] ??= { messages: 0, costUsd: 0, costCny: 0 })
      cur.messages += v.messages
      cur.costUsd += v.costUsd
      cur.costCny += v.costCny
    }
    out.unpricedMessages += t.unpricedMessages
    out.tokens.input += t.tokens.input
    out.tokens.output += t.tokens.output
    out.tokens.cacheWrite += t.tokens.cacheWrite
    out.tokens.cacheRead += t.tokens.cacheRead
  }
  return out
}

export const tokensOf = (t: CostTotals): number => t.tokens.input + t.tokens.output + t.tokens.cacheWrite + t.tokens.cacheRead

/** 只保留选中的项目并重算总计；selected 为 null = 全部。 */
export function filterSummary(s: CostSummary, selected: ReadonlySet<string> | null): CostSummary {
  if (selected === null) return s
  const projects = s.projects.filter((p) => selected.has(p.slug))
  return { totals: sumTotals(projects.map((p) => p.totals)), projects }
}

/** infra 与 worker 分组显示；各组内按金额倒序。 */
export function splitAgents(agents: readonly CostAgentRow[]): { infra: CostAgentRow[]; worker: CostAgentRow[] } {
  const byCost = (a: CostAgentRow, b: CostAgentRow): number => b.totals.costUsd - a.totals.costUsd || b.totals.costCny - a.totals.costCny || a.session.localeCompare(b.session)
  return { infra: agents.filter((a) => a.group === 'infra').sort(byCost), worker: agents.filter((a) => a.group === 'worker').sort(byCost) }
}

// ---- 格式化 ----

export function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '$0.00'
  if (n > 0 && n < 0.01) return '<$0.01'
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** 人民币金额（GLM 国内站按量计费）。 */
export function formatCny(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '¥0.00'
  if (n > 0 && n < 0.01) return '<¥0.01'
  return `¥${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** 金额文本：美元与人民币分币种显示（不折算）；两种都有时用 " + " 连接，都没有显示 $0.00。 */
export function formatCost(t: Pick<CostTotals, 'costUsd' | 'costCny'>): string {
  if (t.costCny > 0 && t.costUsd > 0) return `${formatUsd(t.costUsd)} + ${formatCny(t.costCny)}`
  if (t.costCny > 0) return formatCny(t.costCny)
  return formatUsd(t.costUsd)
}

/** 某个提供方的花费文本（该提供方没有出现过返回 undefined）。 */
export function providerCostText(t: CostTotals, p: CostProvider): string | undefined {
  const v = t.providers[p]
  return v ? formatCost(v) : undefined
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}K`
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`
  return `${(n / 1e9).toFixed(2)}B`
}

/** 占比 0..1；总数为 0 时为 0。 */
export const shareOf = (part: number, total: number): number => (total > 0 ? Math.min(1, Math.max(0, part / total)) : 0)

export const formatPercent = (r: number): string => `${(r * 100).toFixed(r > 0 && r < 0.01 ? 1 : 0)}%`

// ---- 曲线 / 柱状图 ----

/** cost = 美元金额；costCny = 人民币金额（GLM）；tokens = 用量 */
export type Metric = 'cost' | 'costCny' | 'tokens'
export const SERIES_COLORS = ['#5b8def', '#4cc38a', '#f0a04b', '#e5584f', '#b07cf0', '#2fc4c4', '#e2c14b', '#e07cc0', '#8b92a1', '#7bd36b']
export const seriesColor = (i: number): string => SERIES_COLORS[i % SERIES_COLORS.length]

/** 把多个项目的时间线合并：同 key 的序列按桶求和。 */
export function mergeTimelines(list: readonly CostTimeline[]): CostTimeline {
  if (list.length === 1) return list[0]
  const buckets = [...new Set(list.flatMap((t) => t.buckets))].sort()
  const byKey = new Map<string, { label: string; points: Map<string, { costUsd: number; costCny: number; tokens: number }> }>()
  for (const t of list) {
    for (const s of t.series) {
      const entry = byKey.get(s.key) ?? { label: s.label, points: new Map() }
      for (const p of s.points) {
        const cur = entry.points.get(p.bucket) ?? { costUsd: 0, costCny: 0, tokens: 0 }
        entry.points.set(p.bucket, { costUsd: cur.costUsd + p.costUsd, costCny: cur.costCny + p.costCny, tokens: cur.tokens + p.tokens })
      }
      byKey.set(s.key, entry)
    }
  }
  const series: CostTimelineSeries[] = [...byKey.entries()].map(([key, e]) => ({ key, label: e.label, points: buckets.filter((b) => e.points.has(b)).map((b) => ({ bucket: b, ...(e.points.get(b) as { costUsd: number; costCny: number; tokens: number }) })) }))
  return { buckets, series }
}

export interface ChartLine {
  key: string
  label: string
  color: string
  /** 与 buckets 对齐 */
  values: number[]
  total: number
}

export interface ChartModel {
  buckets: string[]
  lines: ChartLine[]
  /** 可见线条的最大值（折线图纵轴上限）；柱状图用 stackMax */
  max: number
  /** 可见线条逐桶合计的最大值（堆叠柱纵轴上限） */
  stackMax: number
}

/** 时间线 → 图表数据：按指标取值、补零对齐桶、按总量倒序着色（"总计"线永远第一）；hidden 中的线不计入坐标上限。 */
export function chartModel(t: CostTimeline, metric: Metric, hidden: ReadonlySet<string> = new Set()): ChartModel {
  const valueOf = (p: { costUsd: number; costCny: number; tokens: number }): number => (metric === 'cost' ? p.costUsd : metric === 'costCny' ? p.costCny : p.tokens)
  const raw = t.series.map((s) => {
    const m = new Map(s.points.map((p) => [p.bucket, valueOf(p)]))
    const values = t.buckets.map((b) => m.get(b) ?? 0)
    return { key: s.key, label: s.label, values, total: values.reduce((a, b) => a + b, 0) }
  })
  const ordered = [...raw.filter((r) => r.key === 'total'), ...raw.filter((r) => r.key !== 'total').sort((a, b) => b.total - a.total || a.label.localeCompare(b.label))]
  const lines = ordered.map((r, i) => ({ ...r, color: seriesColor(i) }))
  const visible = lines.filter((l) => !hidden.has(l.key))
  const max = Math.max(0, ...visible.flatMap((l) => l.values))
  // 堆叠柱不包含"总计"线（它是其他线之和）
  const stackable = visible.filter((l) => l.key !== 'total')
  const stackMax = Math.max(0, ...t.buckets.map((_, i) => stackable.reduce((a, l) => a + l.values[i], 0)))
  return { buckets: t.buckets, lines, max, stackMax }
}

/** 纵轴"好看"的上限：1 / 2 / 5 × 10^n。 */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1
  const exp = Math.floor(Math.log10(v))
  const base = 10 ** exp
  const f = v / base
  const step = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10
  return step * base
}

/** 桶标签：day → MM-DD；hour → HH:00。 */
export function bucketLabel(bucket: string): string {
  // 10 分钟桶（TK-317）：HH:MM；跨天时 0 点的桶带日期
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(bucket) && !bucket.endsWith(':00')) return bucket.slice(11)
  if (/^\d{4}-\d{2}-\d{2} 00:00$/.test(bucket)) return bucket.slice(5)
  if (/^\d{4}-\d{2}-\d{2} \d{2}:00$/.test(bucket)) return bucket.slice(11)
  return /^\d{4}-\d{2}-\d{2}$/.test(bucket) ? bucket.slice(5) : bucket
}

// ---- 按任务 ----

export type TaskSort = 'cost' | 'id-desc' | 'id-asc'
export const TASK_SORT_LABEL: Record<TaskSort, string> = { cost: '金额', 'id-desc': '最新任务', 'id-asc': '最早任务' }

const taskNumber = (id: string): number => Number(id.replace(/\D/g, '')) || 0

/** 合并多个项目的按任务结果（类别金额求和）。 */
export function mergeByTask(list: readonly CostByTask[]): CostByTask {
  const categories: Record<CostCategory, CostTotals> = { scheduling: emptyTotals(), architecture: emptyTotals(), unattributed: emptyTotals() }
  for (const c of Object.keys(categories) as CostCategory[]) categories[c] = sumTotals(list.map((b) => b.categories[c]))
  return { tasks: list.flatMap((b) => b.tasks), categories }
}

export interface TaskFilter {
  /** 状态过滤；null = 全部 */
  status: string | null
  /** 只看某个 agent（角色名）参与的任务；null = 全部 */
  agent: string | null
}

export interface TaskView {
  row: CostTaskRow
  /** 展示的金额：按 agent 过滤时为该 agent 的部分，否则为任务总额 */
  shownCostUsd: number
  /** 同上，人民币计价（GLM）部分 */
  shownCostCny: number
}

/** 过滤并排序任务行（不修改入参）。 */
export function taskRows(tasks: readonly CostTaskRow[], f: TaskFilter, sort: TaskSort): TaskView[] {
  const views = tasks
    .filter((t) => f.status === null || t.status === f.status)
    .map((row): TaskView | undefined => {
      if (f.agent === null) return { row, shownCostUsd: row.totals.costUsd, shownCostCny: row.totals.costCny }
      const a = row.byAgent.find((x) => x.role === f.agent)
      return a ? { row, shownCostUsd: a.totals.costUsd, shownCostCny: a.totals.costCny } : undefined
    })
    .filter((v): v is TaskView => v !== undefined)
  const cmp: Record<TaskSort, (a: TaskView, b: TaskView) => number> = {
    cost: (a, b) => b.shownCostUsd - a.shownCostUsd || b.shownCostCny - a.shownCostCny || taskNumber(b.row.id) - taskNumber(a.row.id),
    'id-desc': (a, b) => taskNumber(b.row.id) - taskNumber(a.row.id) || a.row.project.localeCompare(b.row.project),
    'id-asc': (a, b) => taskNumber(a.row.id) - taskNumber(b.row.id) || a.row.project.localeCompare(b.row.project)
  }
  return views.sort(cmp[sort])
}

export const CATEGORY_LABEL: Record<CostCategory, string> = { architecture: '需求与架构', scheduling: '调度开销', unattributed: '未归属' }

/** 任务里出现过的状态（供状态过滤下拉）。 */
export const taskStatuses = (tasks: readonly CostTaskRow[]): string[] => [...new Set(tasks.map((t) => t.status))].sort()

// ---- CSV ----

/** RFC 4180：含逗号 / 引号 / 换行的单元格加引号；开头为 = + - @ 的文本加单引号前缀防公式注入。 */
export function toCsv(rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  const cell = (v: string | number): string => {
    let s = typeof v === 'number' ? String(v) : v
    if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return `${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`
}

export function summaryCsv(s: CostSummary): string {
  const row = (scope: string, name: string, kind: string, t: CostTotals): Array<string | number> => [scope, name, kind, t.costUsd.toFixed(4), t.costCny.toFixed(4), t.tokens.input, t.tokens.output, t.tokens.cacheRead, t.tokens.cacheWrite, t.messages]
  const rows: Array<Array<string | number>> = [['项目', '会话', '分组', '金额(USD)', '金额(CNY)', '输入tokens', '输出tokens', '缓存读tokens', '缓存写tokens', '消息数']]
  for (const p of s.projects) {
    rows.push(row(p.name, '（合计）', '', p.totals))
    for (const a of p.agents) rows.push(row(p.name, a.session, a.group, a.totals))
  }
  return toCsv(rows)
}

export function tasksCsv(views: readonly TaskView[], categories: CostByTask['categories']): string {
  const rows: Array<Array<string | number>> = [['项目', '任务', '标题', '状态', '金额(USD)', '金额(CNY)', '总tokens', '各agent金额']]
  for (const v of views) {
    const r = v.row
    rows.push([r.project, r.id, r.title, r.status, v.shownCostUsd.toFixed(4), v.shownCostCny.toFixed(4), tokensOf(r.totals), r.byAgent.map((a) => `${a.role}:${formatCost(a.totals)}`).join(' ')])
  }
  for (const c of Object.keys(CATEGORY_LABEL) as CostCategory[]) rows.push(['', '', CATEGORY_LABEL[c], '', categories[c].costUsd.toFixed(4), categories[c].costCny.toFixed(4), tokensOf(categories[c]), ''])
  return toCsv(rows)
}

// ---- 实时（10 分钟）视图（TK-317） ----

export const REALTIME_RANGE_LABEL: Record<CostRealtimeRange, string> = { '6h': '最近 6 小时', '24h': '最近 24 小时', '3d': '最近 3 天' }
export const REALTIME_SERIES_LABEL: Record<CostRealtimeSeries, string> = { total: '总计', project: '按项目', agent: '按 agent' }
/** 实时视图自动刷新间隔：主进程每分钟统计一次，这里同步每分钟取一次（右边缘随时间前进）。 */
export const REALTIME_REFRESH_MS = 60_000

/** 顶部「最近 10 分钟 / 最近 1 小时」的金额文案：美元与人民币分开，都为 0 时显示 $0.00。 */
export const recentCostText = (r: { costUsd: number; costCny: number }): string => formatCost(r)
