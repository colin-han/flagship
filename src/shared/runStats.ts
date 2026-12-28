/** 「运行状态」页（TK-558）：主进程与界面共用的类型。口径见 docs/requirements/run-status.md。 */

export type MessageSource = 'main' | 'discussion' | 'task' | 'review'

export const MESSAGE_SOURCE_LABEL: Record<MessageSource, string> = { main: '主入口', discussion: '讨论', task: '任务留言', review: '按行意见' }

/** 不需要答复、不列为「未答复」的原因。 */
export type NoReplyReason = 'closed' | 'form' | 'expired'

export interface StatMessage {
  project: string
  source: MessageSource
  sentAt: number
  /** 打开原消息用：TK-n / D-n / `#seq`（主入口） */
  ref: string
  /** 消息开头的一小段，只在本机界面里显示 */
  preview: string
  /** 首个针对性答复的时间；没有 = 还没答复 */
  repliedAt?: number
  /** 答复对应关系靠时间推测 */
  inferred: boolean
  /** 首个给出结果（没标 ack）的答复时间（TK-567） */
  resultAt?: number
  resultInferred: boolean
  /** 只先回了一句、结果不用再等的原因 */
  noResult?: NoReplyReason
  /** 有送达记录时的送达时间 */
  deliveredAt?: number
  /** 送达时 Architect 是否正忙（有忙碌记录时） */
  busyAtDelivery?: boolean
  noReply?: NoReplyReason
}

export type StatGranularity = 'hour' | 'day'

export interface RunStatsQuery {
  /** 不传 = 全部项目 */
  projects?: string[]
  granularity: StatGranularity
  /** 往前看多少天（小时视图建议 2） */
  days: number
  excludeInferred: boolean
  deductSleep: boolean
}

export interface LatencyBucket {
  /** `YYYY-MM-DD` 或 `YYYY-MM-DD HH:00`（本地时间） */
  bucket: string
  /** 这一时段发出的消息条数（含还没答复的） */
  count: number
  answered: number
  /** 没有已答复的消息时为 null（画成空白，不是 0） */
  avgMs: number | null
  /** 给出结果的平均时间；同样没有数据为 null */
  resultAvgMs: number | null
}

export interface StatItem {
  project: string
  source: MessageSource
  ref: string
  preview: string
  sentAt: number
  /** 已答复：响应时间；未答复：到现在已经等了多久 */
  ms: number
  inferred: boolean
}

export interface DurationSummary {
  count: number
  avgMs: number | null
  medianMs: number | null
  p90Ms: number | null
}

export interface LatencyStats {
  total: DurationSummary
  /** 从发消息到给出结果（TK-567） */
  result: DurationSummary
  /** 只先回了一句、还没给结果的；ms = 已等多久 */
  pending: StatItem[]
  buckets: LatencyBucket[]
  /** 范围内的消息总数（含未答复与不需要答复的） */
  messages: number
  /** 已答复里靠推测对应的条数（排除推测时仍统计，用于显示占比） */
  inferredCount: number
  answeredCount: number
  unanswered: StatItem[]
  /** 不需要答复、没有列出的条数 */
  noReply: Record<NoReplyReason, number>
  slowest: StatItem[]
  /** 发出 → 送达；历史消息没有送达记录 */
  deliver: DurationSummary
  /** 送达 → 答复 */
  respond: DurationSummary
  /** 有忙碌记录的送达里，送达时 Architect 正忙的条数 / 总数 */
  busyAtDelivery: { busy: number; known: number }
}

export interface BusyBucket {
  bucket: string
  /** 0–1；这一时段没有忙碌记录时为 null */
  ratio: number | null
}

export interface BusyTurn {
  project: string
  session: string
  startAt: number
  ms: number
  /** 这一轮里该会话写过的任务 / 讨论号，以及送达的消息 */
  handled: string[]
}

export interface ArchitectStats {
  /** 最早的忙碌记录时间；没有记录为 undefined（历史数据没有忙闲记录） */
  since?: number
  buckets: BusyBucket[]
  longest: BusyTurn[]
}

export interface FlowStats {
  waitDispatch: DurationSummary
  execute: DurationSummary
  waitMerge: DurationSummary
  merged: number
  rejected: number
}

export interface WorkerUsage {
  project: string
  session: string
  busyMs: number
  /** 相对有记录时段的占比 */
  ratio: number
}

/** 调研助手（docs/requirements/readonly-agents.md） */
export interface ResearchStats {
  /** 范围内派出的次数 */
  count: number
  failed: number
  cancelled: number
  /** 查成的那些：派出到出结果（含排队） */
  done: DurationSummary
}

export interface RunStats {
  latency: LatencyStats
  research: ResearchStats
  /** 从哪个版本起区分「先回一句」与结果；本机还没运行过带该功能的版本时没有 */
  ackSince?: { at: number; version: string }
  architect: ArchitectStats
  flow: FlowStats
  workers: { since?: number; rows: WorkerUsage[] }
  projects: Array<{ slug: string; name: string }>
  /** 本次计算读到的事件数与耗时（性能记录） */
  meta: { events: number; messages: number; tookMs: number }
}
