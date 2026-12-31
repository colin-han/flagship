/**
 * 分诊纠错记录（TK-300）：收件人用 input_handoff 把用户输入转交给别的会话时，写一条 misroute 事件，
 * 供 health-monitor 统计"哪类消息被 triage 转错了"，进而优化分诊规则。
 */
import { FLAGSHIP_EVENT } from './messagePrefix'

export const EXCERPT_MAX = 200

/** 取消息前 200 个字符（按字符而非 UTF-16 单元截断，不劈开 emoji 等代理对）。 */
export function excerptOf(text: string): string {
  return Array.from(text).slice(0, EXCERPT_MAX).join('')
}

/** 时间线默认不显示的事件类型（不算告警，只供分析）；misdirect_check 是已下线的防发错确认留下的旧事件（TK-392）。 */
export const TIMELINE_HIDDEN_KINDS: ReadonlySet<string> = new Set(['input_moved', 'misdirect_check', 'misroute'])

/** 事件里的结构化字段（FlagshipEvent.misroute）。 */
export interface Misroute {
  /** 转交人的角色名（如 task-manager） */
  from: string
  /** 被转交的目标角色名（如 architect） */
  to: string
  reason: string
  /** 用户消息前 200 个字符 */
  excerpt: string
}

/** 一行可读摘要，如 `分诊纠错：task-manager 把 #12 转交给 architect（原因：不是看板对象）`。 */
export function misrouteSummary(inputSeq: number, m: Pick<Misroute, 'from' | 'to' | 'reason'>): string {
  return `分诊纠错：${m.from} 把 #${inputSeq} 转交给 ${m.to}（原因：${m.reason}）`
}

/** 组装 misroute 事件（不含 seq / ts）。 */
export function buildMisrouteEvent(
  actor: string,
  input: { inputSeq: number; from: string; to: string; reason: string; text: string }
): { actor: string; kind: 'misroute'; text: string; misroute: Misroute; inputSeq: number } {
  const misroute: Misroute = { from: input.from, to: input.to, reason: input.reason, excerpt: excerptOf(input.text) }
  return { actor, kind: 'misroute', text: misrouteSummary(input.inputSeq, misroute), misroute, inputSeq: input.inputSeq }
}

/** 转交给目标会话的消息：原文完整保留，开头注明转交人与原因。 */
export function handoffMessage(from: string, reason: string, original: string): string {
  return `用户消息（由 ${from} 转交，原因：${reason}）：\n${original}`
}

/** 反馈给 triage 的注入文本。 */
export function handoffFeedback(inputSeq: number, from: string, to: string, reason: string): string {
  return `${FLAGSHIP_EVENT} 分诊反馈：#${inputSeq} 被 ${from} 转交给 ${to}，原因：${reason}。如果这是分诊规则的盲区，请用 memory_append 记下这类消息以后该转给谁（不要再转发这条消息，它已经送达 ${to}）。`
}
