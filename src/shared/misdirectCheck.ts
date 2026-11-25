/**
 * 防发错项目确认结果的记录（TK-178）：每次确认都写一条 misdirect_check 事件，
 * 供 health-monitor 分析误报（用户选"仍发到本项目"），进而优化项目关键词或检测规则。
 */

export const MISDIRECT_SOURCES = ['app', 'triage'] as const
export type MisdirectSource = (typeof MISDIRECT_SOURCES)[number]

export const MISDIRECT_DECISIONS = ['send_anyway', 'forward', 'cancel'] as const
export type MisdirectDecisionKind = (typeof MISDIRECT_DECISIONS)[number]

/** 被判定的目标项目和命中的关键词。 */
export interface MisdirectHit {
  slug: string
  name: string
  term: string
}

/** 事件里的结构化字段（FlagshipEvent.misdirect）。 */
export interface MisdirectCheck {
  source: MisdirectSource
  decision: MisdirectDecisionKind
  /** 当前项目 slug */
  current: string
  hit: MisdirectHit
  /** 消息前 200 个字符 */
  excerpt: string
}

export const EXCERPT_MAX = 200

/** 取消息前 200 个字符（按字符而非 UTF-16 单元截断，不劈开 emoji 等代理对）。 */
export function excerptOf(text: string): string {
  return Array.from(text).slice(0, EXCERPT_MAX).join('')
}

const DECISION_TEXT: Record<MisdirectDecisionKind, (current: string, hit: MisdirectHit) => string> = {
  send_anyway: (current) => `仍发到 ${current}`,
  forward: (_c, hit) => `改发到 ${hit.name}`,
  cancel: () => '取消发送'
}

/** 一行可读摘要，如 `防发错确认：仍发到 flagship（命中 lupin 的关键词 "日志"）`，方便直接 tail 查看。 */
export function misdirectSummary(c: Pick<MisdirectCheck, 'decision' | 'current' | 'hit'>): string {
  const term = c.hit.term === '' ? '' : `命中 ${c.hit.name} 的关键词 "${c.hit.term}"`
  return `防发错确认：${DECISION_TEXT[c.decision](c.current, c.hit)}${term ? `（${term}）` : ''}`
}

/** 组装 misdirect_check 事件（不含 seq / ts）：actor 由调用方给（app 用 user，triage 用会话名）。 */
export function buildMisdirectEvent(
  actor: string,
  input: { source: MisdirectSource; decision: MisdirectDecisionKind; current: string; hit: MisdirectHit; text: string; inputSeq?: number }
): { actor: string; kind: 'misdirect_check'; text: string; misdirect: MisdirectCheck; inputSeq?: number } {
  const misdirect: MisdirectCheck = { source: input.source, decision: input.decision, current: input.current, hit: input.hit, excerpt: excerptOf(input.text) }
  return { actor, kind: 'misdirect_check', text: misdirectSummary(misdirect), misdirect, ...(input.inputSeq !== undefined ? { inputSeq: input.inputSeq } : {}) }
}

/** 时间线默认不显示的事件类型（不算告警，只供分析）。 */
export const TIMELINE_HIDDEN_KINDS: ReadonlySet<string> = new Set(['input_moved', 'misdirect_check', 'misroute'])
