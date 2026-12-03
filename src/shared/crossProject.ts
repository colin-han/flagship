/** 跨项目话题（D-68 / TK-361）：architect ↔ architect 的问答 / 请求；界面与主进程共用。 */
export type XKind = 'question' | 'request'
export type XStatus = 'active' | 'ended' | 'void'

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
}
