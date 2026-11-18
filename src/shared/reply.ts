import type { EventKind, FlagshipEvent, ReplyTo } from './types'

/** 回复引用快照里保留的原文长度（前 200 字）。 */
export const REPLY_EXCERPT_MAX = 200

/** 可被回复的主入口消息（TK-147）：agent 发给用户的消息、提问卡片、用户自己的输入、app 的错误告警；其余折叠流水事件不提供回复。 */
export const REPLYABLE_KINDS: ReadonlySet<EventKind> = new Set<EventKind>(['message_to_user', 'post_to_user', 'question_to_user', 'user_input', 'error'])

export const isReplyable = (e: Pick<FlagshipEvent, 'kind'>): boolean => REPLYABLE_KINDS.has(e.kind)

/** 原文前 REPLY_EXCERPT_MAX 个字符（按码点切，不截断代理对）。 */
export const replyExcerpt = (text: string): string => [...text.trim()].slice(0, REPLY_EXCERPT_MAX).join('')

/** 引用快照：excerpt 取原文前 200 字，actor / ts 取原事件。 */
export const replyToOf = (e: Pick<FlagshipEvent, 'seq' | 'actor' | 'ts' | 'text'>): ReplyTo => ({ seq: e.seq, actor: e.actor, ts: e.ts, excerpt: replyExcerpt(e.text) })

/**
 * 回复的默认收件人：原消息发送者是本项目会话时就是它（等同于 @ 它）；
 * 来自 app（flagship / flagship-app / watchdog 等）或用户自己时没有，照常交给 triage 分诊。
 */
export function replyRecipient(actor: string, sessionNames: Readonly<Record<string, string>>): string | undefined {
  return Object.values(sessionNames).includes(actor) ? actor : undefined
}

/** 回复收件人并入 @ 指名：去重、保持顺序（回复对象在前）。 */
export const mergeReplyMentions = (recipient: string | undefined, mentions: readonly string[]): string[] => (recipient === undefined ? [...mentions] : [recipient, ...mentions.filter((m) => m !== recipient)])

const pad = (n: number): string => String(n).padStart(2, '0')

/** 引用前缀里的时间：本地 HH:MM；解析不了就省略。 */
export function replyTimeText(ts: string | undefined): string {
  if (!ts) return ''
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '' : `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 转发给 agent 的引用前缀：`[回复 #<seq> <发送者> <时间>："<原文前 200 字>"]`（含换行），收件人据此知道用户在回应哪条。 */
export function replyPrefix(r: ReplyTo): string {
  const time = replyTimeText(r.ts)
  return `[回复 #${r.seq} ${r.actor}${time ? ` ${time}` : ''}："${r.excerpt.replace(/\s*\n\s*/g, ' ')}"]\n`
}

/** 注入给 triage / 会话的文本：有引用时带引用前缀，没有就是原文。 */
export const withReplyPrefix = (text: string, r: ReplyTo | undefined): string => (r ? replyPrefix(r) + text : text)

/** 每条被回复消息的回复 seq 列表（按时间顺序）：原 seq → 回复它的 user_input seq。 */
export function replyIndex(events: readonly FlagshipEvent[]): Map<number, number[]> {
  const out = new Map<number, number[]>()
  for (const e of events) if (e.kind === 'user_input' && e.replyTo) out.set(e.replyTo.seq, [...(out.get(e.replyTo.seq) ?? []), e.seq])
  return out
}
