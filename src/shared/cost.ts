/** 成本统计（TK-72）：主进程与界面共用的类型。金额是"按 API 价格估算"，订阅用户的实际支出不等于此金额。 */

/** 每百万 token 的美元单价。 */
export interface ModelPrice {
  input: number
  output: number
  /** 缓存写入（5 分钟 TTL） */
  cacheWrite: number
  cacheRead: number
}

export interface TokenCounts {
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
}

export interface CostTotals {
  messages: number
  tokens: TokenCounts
  /** 已定价部分的金额（美元） */
  costUsd: number
  /** 未知模型（没有价格）的消息数：只统计 tokens，金额不含这部分（界面标"未定价"） */
  unpricedMessages: number
}

/** 时间范围（ISO 时间字符串，含 from、不含 to；缺省为不限）。 */
export interface CostRange {
  from?: string
  to?: string
}

export interface CostAgentRow {
  role: string
  /** 会话名（同一角色历次会话合并；无法对应到会话名时为角色名） */
  session: string
  group: 'infra' | 'worker'
  totals: CostTotals
}

export interface CostProjectRow {
  slug: string
  name: string
  totals: CostTotals
  agents: CostAgentRow[]
}

export interface CostSummary {
  totals: CostTotals
  projects: CostProjectRow[]
}

/** 任务以外的归集类别：调度开销（infra 会话）、需求与架构（architect 不属于任何任务的消息）、未归属。 */
export type CostCategory = 'scheduling' | 'architecture' | 'unattributed'

export interface CostTaskRow {
  project: string
  id: string
  title: string
  status: string
  totals: CostTotals
  /** 按角色拆分 */
  byAgent: Array<{ role: string; totals: CostTotals }>
}

export interface CostByTask {
  tasks: CostTaskRow[]
  categories: Record<CostCategory, CostTotals>
}

export type CostSeries = 'total' | 'project' | 'module' | 'agent'
export type CostGroupBy = 'day' | 'hour'

export interface CostTimelineSeries {
  key: string
  label: string
  points: Array<{ bucket: string; costUsd: number; tokens: number }>
}

export interface CostTimeline {
  /** 有数据的时间桶（本地时区；day 为 YYYY-MM-DD，hour 为 YYYY-MM-DD HH:00），升序 */
  buckets: string[]
  series: CostTimelineSeries[]
}

export interface CostTimelineQuery {
  range: CostRange
  groupBy: CostGroupBy
  project?: string
  series: CostSeries
  /** series=module 时，把 worker 合计展开为各个 worker */
  expandWorkers?: boolean
}
