/** 跨项目话题（D-68 / TK-361）：architect ↔ architect 的问答 / 请求；界面与主进程共用。 */
export type XKind = 'question' | 'request'
export type XStatus = 'active' | 'ended' | 'void'

/** 协调者作为发起方时的占位标识：项目标识不能以下划线开头，不会撞上真实项目 */
export const COORDINATOR_PEER = '_coordinator'
/** 协调者跟进一个请求的几种时机，每种只叫醒它一次 */
export type XFollowUp = 'answered' | 'rejected' | 'overdue' | 'undelivered' | 'capped'

export interface XMessage {
  /** 在该 X-n 内的序号，从 1 起 */
  n: number
  /** 发送方项目 slug */
  from: string
  body: string
  at: number
  /** 收件方 architect 已接收（注入写出，或它读取 / 回复了该 X-n）的时间；未接收为 undefined */
  ackAt?: number
}

export interface XThread {
  id: string
  kind: XKind
  /** 发起方 / 接收方项目 slug 与当时的显示名 */
  from: string
  fromName: string
  to: string
  toName: string
  status: XStatus
  createdAt: number
  endedAt?: number
  endReason?: string
  messages: XMessage[]
  /** 以下只用于协调者发起的请求 */
  /** 是否在转达用户已同意的安排 */
  relayed?: boolean
  /** 对方拒绝了 */
  rejected?: boolean
  /** 达到消息条数上限自动结束，不代表有结论 */
  capped?: boolean
  /** 已经为哪些时机叫醒过协调者 */
  followed?: XFollowUp[]
}
