/**
 * 防发错项目（TK-136）：发送前在本地检测"这条消息像是给别的已打开项目的"，不经过 agent。
 * 匹配词 = 项目名 + slug + 项目配置里的 keywords；大小写不敏感；
 * 纯 ASCII 的词按词边界匹配（"lupin" 不命中 "lupines"），含中文等非 ASCII 字符的词按子串匹配。
 */

export interface ProjectTerms {
  slug: string
  name: string
  /** 匹配词（已含项目名、slug、keywords，去重去空） */
  terms: string[]
}

export const MAX_KEYWORDS = 20
export const MAX_KEYWORD_LENGTH = 50

/** 项目的匹配词：名称 + slug + keywords（trim、去空、大小写不敏感去重）。 */
export function termsOfProject(p: { slug: string; name: string; keywords?: readonly string[] }): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of [p.name, p.slug, ...(p.keywords ?? [])]) {
    const t = raw.trim()
    const key = t.toLowerCase()
    if (t === '' || seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

/** 规整用户输入的关键词：trim、去空、去重、限制数量与长度。 */
export function normalizeKeywords(raw: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const k of raw) {
    const t = k.trim().slice(0, MAX_KEYWORD_LENGTH)
    const key = t.toLowerCase()
    if (t === '' || seen.has(key)) continue
    seen.add(key)
    out.push(t)
    if (out.length >= MAX_KEYWORDS) break
  }
  return out
}

/** 把"逗号 / 顿号 / 换行"分隔的文本拆成关键词数组（设置页输入框用）。 */
export function parseKeywordText(text: string): string[] {
  return normalizeKeywords(text.split(/[,，、;；\n]+/))
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 文本里是否出现了某个匹配词。 */
export function textHasTerm(text: string, term: string): boolean {
  const t = term.trim()
  if (t === '') return false
  // 含非 ASCII（中文等）：没有"词边界"可言，按子串匹配。
  // eslint-disable-next-line no-control-regex
  if (/[^\u0000-\u007f]/.test(t)) return text.toLowerCase().includes(t.toLowerCase())
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(t)}(?![A-Za-z0-9_])`, 'i').test(text)
}

export function textMentions(text: string, terms: readonly string[]): string | undefined {
  return terms.find((t) => textHasTerm(text, t))
}

export interface CrossProjectHit {
  slug: string
  name: string
  /** 命中的匹配词 */
  term: string
}

/**
 * 消息命中某个**其他**已打开项目的匹配词，且没有命中当前项目的匹配词时，返回那个项目（多个时取列表里第一个）；
 * 两边都命中（或都没命中）不拦截，返回 undefined。
 */
export function findCrossProject(text: string, current: ProjectTerms, others: readonly ProjectTerms[]): CrossProjectHit | undefined {
  if (textMentions(text, current.terms) !== undefined) return undefined
  for (const o of others) {
    if (o.slug === current.slug) continue
    const term = textMentions(text, o.terms)
    if (term !== undefined) return { slug: o.slug, name: o.name, term }
  }
  return undefined
}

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
