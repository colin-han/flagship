/** 成本统计（TK-72）：主进程与界面共用的类型。金额是"按 API 价格估算"，订阅用户的实际支出不等于此金额。 */

/** 建项目助手会话（D-96 / TK-475）在成本里的角色名；建成了的项目里按它显示，没建成的计入全局「未归属」行。 */
export const SETUP_ASSISTANT_ROLE = '建项目助手'
/** 「未归属」行（建项目助手没建成项目留下的费用）在汇总里的占位 slug 与显示名；只在「全部项目」视图里出现。 */
export const UNATTRIBUTED_SLUG = '__unattributed__'
export const UNATTRIBUTED_NAME = '未归属'

/** 跨项目协调者：不属于任何项目，单独一行；只在「全部项目」视图里出现。 */
export const COORDINATOR_COST_SLUG = '__coordinator__'

/** Jev（TypeSafe System One，D-88）调用在成本里的角色名与「会话名」（Jev 是 HTTP 接口，没有 transcript，用这两个固定名把调用记录并进现有的按项目 / 角色聚合）。 */
export const JEV_TRIAGE_ROLE = 'Jev（分诊）'
export const JEV_EVAL_ROLE = 'Jev（评测）'
export const JEV_TRIAGE_SESSION = 'jev:triage'
export const JEV_EVAL_SESSION = 'jev:eval'

/** 左栏「正在做什么」的总结调用（TK-540）：单独记账的角色名与「会话名」。 */
export const ACTIVITY_ROLE = '活动总结'
export const ACTIVITY_SESSION = 'activity:summary'

/** 合并前的一次性审查（TK-556）：单独记账的角色名与「会话名」。 */
export const REVIEW_ROLE = '审查'
export const REVIEW_SESSION = 'review:decision'

/** 调研助手（docs/requirements/readonly-agents.md）：单独记账的角色名与「会话名」。 */
export const RESEARCH_ROLE = '调研'
export const RESEARCH_SESSION = 'research:assistant'

/** 币种：缺省 USD；智谱国内站按量计费为 CNY（TK-191）。 */
export type Currency = 'USD' | 'CNY'

/** 分档价：一条消息满足条件（输入 = 本条的全部提示 tokens，含缓存；输出 = 本条输出 tokens）时用这一档；按顺序取第一个命中的。 */
export interface PriceTier {
  inputLt?: number
  inputGte?: number
  outputLt?: number
  outputGte?: number
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
}

/** 每百万 token 的单价（币种见 currency，缺省美元）。 */
export interface ModelPrice {
  input: number
  output: number
  /** 缓存写入（5 分钟 TTL） */
  cacheWrite: number
  cacheRead: number
  currency?: Currency
  /** 分档价（如 glm-4.7 按输入 / 输出长度分档）；没有命中任何一档时用上面的基础价 */
  tiers?: readonly PriceTier[]
}

/** 提供方：官方 Claude、智谱 GLM、Jev、其他（未知前缀）。 */
export type CostProvider = 'claude' | 'glm' | 'jev' | 'other'
export const PROVIDER_LABEL: Record<CostProvider, string> = { claude: '官方 Claude', glm: '智谱 GLM', jev: 'Jev', other: '其他' }

/** 按模型 id 判断提供方。 */
export function providerOf(model: string): CostProvider {
  const m = model.toLowerCase()
  if (m.startsWith('claude-')) return 'claude'
  if (m.startsWith('glm-')) return 'glm'
  if (m.startsWith('jev-')) return 'jev'
  return 'other'
}

/** 某个提供方的汇总：各币种金额分开记。 */
export interface ProviderTotals {
  messages: number
  costUsd: number
  costCny: number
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
  /** 已定价部分中美元计价的金额 */
  costUsd: number
  /** 已定价部分中人民币计价的金额（GLM 国内站，TK-191）；默认与美元分开显示，不折算 */
  costCny: number
  /** 按提供方拆分（只含出现过的提供方）：总计 / 按 agent 都能看出 GLM 的花费 */
  providers: Partial<Record<CostProvider, ProviderTotals>>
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
  points: Array<{ bucket: string; costUsd: number; costCny: number; tokens: number }>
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

// ---- 实时（10 分钟）曲线（TK-317） ----

/** 实时视图的范围：最近 6 小时 / 24 小时 / 3 天。 */
export type CostRealtimeRange = '6h' | '24h' | '3d'
/** 实时视图的系列：总计 / 按项目 / 按 agent。 */
export type CostRealtimeSeries = 'total' | 'project' | 'agent'

export const REALTIME_BUCKET_MS = 10 * 60_000
/** 范围 → 毫秒 */
export const REALTIME_RANGE_MS: Record<CostRealtimeRange, number> = { '6h': 6 * 3_600_000, '24h': 24 * 3_600_000, '3d': 3 * 24 * 3_600_000 }

export interface CostRealtimeQuery {
  range: CostRealtimeRange
  series: CostRealtimeSeries
  /** 只看这些项目（缺省全部） */
  projects?: string[]
}

export interface CostRealtimeRecent {
  costUsd: number
  costCny: number
  tokens: number
}

export interface CostRealtime {
  /** 10 分钟桶（本地时区，标签 `YYYY-MM-DD HH:MM`，升序、连续、没有消耗补 0；每个系列都有全部桶的点） */
  timeline: CostTimeline
  /** 正在进行的桶（最右侧，标签与 buckets 最后一项相同） */
  currentBucket: string
  /** 最近 10 分钟 / 最近 1 小时的等效金额与 tokens（与系列无关） */
  tenMin: CostRealtimeRecent
  hour: CostRealtimeRecent
}
