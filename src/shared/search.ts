/**
 * ⌘P 全局搜索（D-59 / TK-320）：主进程与界面共用的类型和纯函数。
 * 主进程把当前项目的任务、讨论、agent、Monitor、scheduler、阶段整理成 {@link SearchDoc}（含拼音首字母，见 main/search），
 * 查询时调用 {@link searchDocs} 得到分组、排序后的结果与命中片段。这里不依赖拼音库，界面只引用类型与常量。
 */

/** 「全部」页签下的分组顺序，也是页签顺序 */
export const SEARCH_KINDS = ['task', 'discussion', 'agent', 'monitor', 'scheduler', 'phase', 'doc', 'setting', 'command'] as const
export const SEARCH_TABS = ['all', ...SEARCH_KINDS] as const
export type SearchKind = (typeof SEARCH_KINDS)[number]
export type SearchTab = (typeof SEARCH_TABS)[number]
export const SEARCH_KIND_LABEL: Record<SearchTab, string> = { all: '全部', task: '任务', discussion: '讨论', agent: 'agent', monitor: 'Monitor', scheduler: 'scheduler', phase: '阶段', doc: '文档', setting: '设置', command: '操作' }

/** 「全部」页签下每组最多显示的条数 */
export const GROUP_LIMIT = 5
/** 单类型页签最多返回的条数（其余只计数） */
export const TAB_LIMIT = 200
/** 最近访问保留的条数 */
export const RECENT_LIMIT = 10

/**
 * 动作：detail = 在详情抽屉打开 target（任务 / 讨论 / 设置 / scheduler / 阶段）；terminal = 中栏打开会话终端（target 为会话名）；
 * setting = 打开设置页定位到 target（`global:<id>` / `project:<id>`）；command = 执行操作 target（commandCatalog 的 id）
 */
export interface SearchAction {
  type: 'detail' | 'terminal' | 'setting' | 'command'
  label: string
  target: string
}

/** 历史记录的一条（进展记录 / 留言 / 讨论回复）：label 如“进展记录 · 11-25” */
export interface SearchHistoryEntry {
  label: string
  text: string
}

/** 匹配档位：编号 > 名字 > 标题 > 内容 > 历史记录 */
export type SearchTier = 'id' | 'name' | 'title' | 'content' | 'history'
const TIER_RANK: Record<SearchTier, number> = { id: 0, name: 1, title: 2, content: 3, history: 4 }

/** 一个可搜索对象（主进程构建）。 */
export interface SearchDoc {
  kind: SearchKind
  /** 唯一键（同类内）：任务 / 讨论 / scheduler / 阶段为编号，agent / Monitor 为会话名 */
  key: string
  /** 显示用编号：TK-1 / D-2 / W-3 / M-1 / S-2 / P-1；没有编号的 infra 会话为角色名 */
  label: string
  /** 编号数字（编号模式前缀匹配用）；没有编号为 undefined */
  num?: number
  /** 子任务所属父任务的 key：命中子任务时父任务一起列出 */
  parentKey?: string
  /** 名字（agent / Monitor / scheduler 显示名、阶段名）与其拼音首字母（小写） */
  name?: string
  nameInitials?: string
  /** 标题（任务 / 讨论）与其拼音首字母（小写） */
  title?: string
  titleInitials?: string
  /** 内容（任务正文、讨论问题陈述、Monitor 处理要求、scheduler 模板）与其位置名（如“正文”） */
  content?: string
  contentLabel?: string
  /** 只参与匹配、不显示的词（说明、同义词及其拼音首字母） */
  keywords?: string
  /** 结果行右侧显示的位置或快捷键 */
  location?: string
  /** 历史记录（进展记录、留言、讨论回复） */
  history?: SearchHistoryEntry[]
  /** 已结束（已完成 / 已合并 / 已发布 / 已取消 / 已归档 / 已定论）：同档内排在后面 */
  done: boolean
  /** 最近更新时间（ISO） */
  updatedAt?: string
  /** 预览栏的属性行，如 ["状态：执行中", "负责人：W-1（Alice）"] */
  meta: string[]
  /** 预览栏正文（前若干行） */
  preview?: string
  /** ↩ 执行 actions[0]，⇧↩ 执行 actions[1]（agent / Monitor：终端、设置） */
  actions: SearchAction[]
  /** 最近访问的 ref 别名：打开过这些 ref 视为访问了该对象（详情 ref、`term:<会话名>`） */
  refs: string[]
}

/** 命中片段：text 为截取的一行，ranges 为命中词在 text 中的位置 [start, end) */
export interface SearchSnippet {
  text: string
  ranges: Array<[number, number]>
}

/** 结果里的一条（不含大段正文，只带预览所需）。 */
export interface SearchHit {
  doc: Omit<SearchDoc, 'content' | 'history' | 'nameInitials' | 'titleInitials' | 'refs' | 'keywords'>
  tier: SearchTier
  /** 命中位置（内容 / 历史记录），如“正文”“进展记录 · 11-25” */
  where?: string
  snippet?: SearchSnippet
  /** 排在所属父任务下面的子任务 */
  under?: boolean
}

export interface SearchGroup {
  kind: SearchKind
  hits: SearchHit[]
  /** 该类命中总数（hits 可能被截断） */
  total: number
}

export interface SearchResult {
  /** 实际生效的页签（输入 `t:` 等前缀时与请求的不同） */
  tab: SearchTab
  /** 编号模式（输入如 t30 / w） */
  idMode: boolean
  groups: SearchGroup[]
}

const ID_LETTER: Record<string, SearchKind> = { t: 'task', tk: 'task', d: 'discussion', w: 'agent', m: 'monitor', s: 'scheduler', p: 'phase', f: 'doc' }
const PREFIX_RE = /^\s*([tdwmspf]):\s*(.*)$/is
const ID_RE = /^\s*(tk|[stmwdp])-?(\d*)\s*$/i

export interface ParsedQuery {
  /** `t:` 等类型前缀指定的类型 */
  kind?: SearchKind
  /** 编号模式：类型与数字前缀（可为空串，即列出该类全部） */
  id?: { kind: SearchKind; digits: string }
  /** 文本模式的词（小写，已去重） */
  terms: string[]
}

/** 解析输入：类型前缀 `t:` / `d:` / `w:` / `m:` / `s:` / `p:`，编号模式 `^\s*(tk|[stmwdp])-?\d*$`，否则按空白拆词。 */
export function parseQuery(raw: string): ParsedQuery {
  let rest = raw
  let kind: SearchKind | undefined
  const pm = PREFIX_RE.exec(raw)
  if (pm) {
    kind = ID_LETTER[pm[1].toLowerCase()]
    rest = pm[2]
  }
  const im = ID_RE.exec(rest)
  if (im) {
    const idKind = ID_LETTER[im[1].toLowerCase()]
    // 类型前缀与编号字母冲突（如 d:t3）时按文本搜索
    if (kind === undefined || kind === idKind) return { ...(kind ? { kind } : {}), id: { kind: idKind, digits: im[2] }, terms: [] }
  }
  const terms = [...new Set(rest.toLowerCase().split(/\s+/).filter((t) => t !== ''))]
  return { ...(kind ? { kind } : {}), terms }
}

/** 子序列匹配：term 的字符按顺序出现在 text 里，且跨度不超过 term 长度的 4 倍（避免长标题里零散命中的噪声）。 */
export function subsequence(text: string, term: string): boolean {
  if (term.length < 2) return false
  let start = -1
  let i = 0
  for (let j = 0; j < text.length && i < term.length; j++) {
    if (text[j] !== term[i]) continue
    if (i === 0) start = j
    i++
    if (i === term.length) {
      if (j - start + 1 <= term.length * 4) return true
      // 跨度太大：从下一个首字符位置重新找
      j = start
      i = 0
    }
  }
  return false
}

/** 名字 / 标题的匹配：包含 = 2，拼音首字母包含 = 1.5，子序列（原文或首字母）= 1，不匹配 = 0。 */
function fuzzyScore(text: string | undefined, initials: string | undefined, term: string): number {
  if (!text) return 0
  const lower = text.toLowerCase()
  if (lower.includes(term)) return 2
  if (initials && initials.includes(term)) return 1.5
  if (subsequence(lower, term) || (initials !== undefined && subsequence(initials, term))) return 1
  return 0
}

interface Scored {
  doc: SearchDoc
  tier: SearchTier
  /** 档内的精确度：包含匹配在模糊匹配之前 */
  exact: boolean
  where?: string
  snippet?: SearchSnippet
}

/** 截一行片段：以首个命中为中心，前后各约 30 字，标出全部词的位置。 */
export function makeSnippet(text: string, terms: readonly string[], radius = 30): SearchSnippet | undefined {
  const flat = text.replace(/\s+/g, ' ')
  const lower = flat.toLowerCase()
  const first = Math.min(...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0))
  if (!Number.isFinite(first)) return undefined
  const start = Math.max(0, first - radius)
  const end = Math.min(flat.length, first + radius * 2)
  const prefix = start > 0 ? '…' : ''
  const body = flat.slice(start, end)
  const ranges: Array<[number, number]> = []
  const lb = body.toLowerCase()
  for (const t of terms) {
    let from = 0
    for (;;) {
      const i = lb.indexOf(t, from)
      if (i < 0) break
      ranges.push([i + prefix.length, i + prefix.length + t.length])
      from = i + t.length
    }
  }
  ranges.sort((a, b) => a[0] - b[0])
  return { text: `${prefix}${body}${end < flat.length ? '…' : ''}`, ranges }
}

/** 文本模式下一个对象的匹配：先找能容纳全部词的最高档；否则每个词取各自最高档，整体按最低的那个词。 */
function scoreText(doc: SearchDoc, terms: readonly string[]): Scored | undefined {
  const name = terms.map((t) => fuzzyScore(doc.name, doc.nameInitials, t))
  if (name.every((s) => s > 0)) return { doc, tier: 'name', exact: name.every((s) => s === 2) }
  const title = terms.map((t) => fuzzyScore(doc.title, doc.titleInitials, t))
  if (title.every((s) => s > 0)) return { doc, tier: 'title', exact: title.every((s) => s === 2) }
  const content = `${doc.content ?? ''}\n${doc.keywords ?? ''}`.toLowerCase()
  const inContent = terms.map((t) => content.includes(t))
  if (inContent.every(Boolean)) return { doc, tier: 'content', exact: true, ...(doc.contentLabel ? { where: doc.contentLabel } : {}), ...snippetOf(doc.content ?? '', terms) }
  const history = doc.history ?? []
  const entry = history.find((h) => terms.every((t) => h.text.toLowerCase().includes(t)))
  if (entry) return { doc, tier: 'history', exact: true, where: entry.label, ...snippetOf(entry.text, terms) }
  // 词分散在不同字段：每个词都必须有处命中，档位取最差的词
  let worst: SearchTier = 'name'
  let hitEntry: SearchHistoryEntry | undefined
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i]
    let tier: SearchTier | undefined
    if (name[i] > 0) tier = 'name'
    else if (title[i] > 0) tier = 'title'
    else if (inContent[i]) tier = 'content'
    else {
      const h = history.find((x) => x.text.toLowerCase().includes(t))
      if (h) {
        tier = 'history'
        hitEntry ??= h
      }
    }
    if (tier === undefined) return undefined
    if (TIER_RANK[tier] > TIER_RANK[worst]) worst = tier
  }
  if (worst === 'history' && hitEntry) return { doc, tier: worst, exact: false, where: hitEntry.label, ...snippetOf(hitEntry.text, terms) }
  if (worst === 'content') return { doc, tier: worst, exact: false, ...(doc.contentLabel ? { where: doc.contentLabel } : {}), ...snippetOf(doc.content ?? '', terms) }
  return { doc, tier: worst, exact: false }
}

function snippetOf(text: string, terms: readonly string[]): { snippet?: SearchSnippet } {
  const s = makeSnippet(text, terms)
  return s ? { snippet: s } : {}
}

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0)

/** 同档内排序：包含匹配在模糊之前 → 未结束在前 → 最近更新在前。 */
function compareText(a: Scored, b: Scored): number {
  return TIER_RANK[a.tier] - TIER_RANK[b.tier] || Number(b.exact) - Number(a.exact) || Number(a.doc.done) - Number(b.doc.done) || time(b.doc.updatedAt) - time(a.doc.updatedAt)
}

/** 编号模式排序：精确相等在前，其次按编号；没有编号（infra 会话）排最后、按名称。 */
function compareId(digits: string) {
  return (a: Scored, b: Scored): number => {
    const ea = digits !== '' && String(a.doc.num) === digits
    const eb = digits !== '' && String(b.doc.num) === digits
    return Number(eb) - Number(ea) || (a.doc.num ?? Infinity) - (b.doc.num ?? Infinity) || a.doc.label.localeCompare(b.doc.label)
  }
}

/** 结果条目（去掉大段文本与内部字段，减小 IPC 体积）。 */
export function toHit(s: Pick<Scored, 'doc' | 'tier' | 'where' | 'snippet'>): SearchHit {
  const { content: _c, history: _h, nameInitials: _n, titleInitials: _t, refs: _r, keywords: _k, ...doc } = s.doc
  void _c
  void _h
  void _n
  void _t
  void _r
  void _k
  return { doc, tier: s.tier, ...(s.where ? { where: s.where } : {}), ...(s.snippet ? { snippet: s.snippet } : {}) }
}

/** 子任务和它的父任务排在一起：父任务（命中与否）在前，取组内第一个相关命中的位置。 */
function withParents(hits: readonly Scored[], docs: readonly SearchDoc[]): SearchHit[] {
  const byKey = new Map(docs.filter((d) => d.kind === 'task').map((d) => [d.key, d]))
  const found = new Map(hits.map((h) => [h.doc.key, h]))
  const done = new Set<string>()
  return hits.flatMap((h) => {
    if (done.has(h.doc.key)) return []
    const parent = h.doc.parentKey === undefined ? undefined : byKey.get(h.doc.parentKey)
    const head = parent ?? h.doc
    const family = hits.filter((x) => x.doc.parentKey === head.key && !done.has(x.doc.key))
    for (const x of [head.key, ...family.map((f) => f.doc.key)]) done.add(x)
    return [toHit(found.get(head.key) ?? { doc: head, tier: h.tier }), ...family.map((f) => ({ ...toHit(f), under: true }))]
  })
}

/**
 * 搜索：返回按类型分组的结果。「全部」页签每组最多 {@link GROUP_LIMIT} 条（total 为总数，界面据此显示「更多」）；
 * 单类型页签只有一组，最多 {@link TAB_LIMIT} 条。空输入返回空分组（界面改显示最近访问）。
 */
export function searchDocs(docs: readonly SearchDoc[], raw: string, requestedTab: SearchTab): SearchResult {
  const q = parseQuery(raw)
  const tab: SearchTab = q.kind ?? requestedTab
  const pool = tab === 'all' ? docs : docs.filter((d) => d.kind === tab)
  let scored: Scored[]
  if (q.id) {
    const { kind, digits } = q.id
    scored = pool.filter((d) => d.kind === kind && (digits === '' || (d.num !== undefined && String(d.num).startsWith(digits)))).map((doc) => ({ doc, tier: 'id' as const, exact: true }))
    scored.sort(compareId(digits))
  } else if (q.terms.length === 0) {
    return { tab, idMode: false, groups: [] }
  } else {
    scored = pool.flatMap((d) => {
      const s = scoreText(d, q.terms)
      return s ? [s] : []
    })
    scored.sort(compareText)
  }
  const limit = tab === 'all' ? GROUP_LIMIT : TAB_LIMIT
  const groups: SearchGroup[] = []
  for (const kind of tab === 'all' ? SEARCH_KINDS : [tab]) {
    const all = scored.filter((s) => s.doc.kind === kind)
    if (all.length > 0) groups.push({ kind, hits: kind === 'task' ? withParents(all.slice(0, limit), pool) : all.slice(0, limit).map(toHit), total: all.length })
  }
  // 编号模式：编号精确命中的对象所在的组排到最前
  if (q.id && q.id.digits !== '') {
    const exactKind = scored.find((s) => String(s.doc.num) === q.id?.digits)?.doc.kind
    if (exactKind) groups.sort((a, b) => Number(b.kind === exactKind) - Number(a.kind === exactKind))
  }
  return { tab, idMode: q.id !== undefined, groups }
}

/** 最近访问记录：ref 为详情 ref（TK-1 / D-2 / S-1 / P-1 / session:<会话名> / monitor:<名>）或 `term:<会话名>`。 */
export interface RecentEntry {
  ref: string
  at: string
}

/** 记一次访问：同一 ref 移到最前，最多保留 limit 条。 */
export function pushRecent(list: readonly RecentEntry[], ref: string, at: string, limit = RECENT_LIMIT * 3): RecentEntry[] {
  return [{ ref, at }, ...list.filter((e) => e.ref !== ref)].slice(0, limit)
}

/** 最近访问 → 结果条目：按 ref 找对象（同一对象只出现一次），最多 {@link RECENT_LIMIT} 条；找不到的（已删除）跳过。 */
export function resolveRecent(list: readonly RecentEntry[], docs: readonly SearchDoc[]): SearchHit[] {
  const byRef = new Map<string, SearchDoc>()
  for (const d of docs) for (const r of d.refs) byRef.set(r, d)
  const seen = new Set<string>()
  const out: SearchHit[] = []
  for (const e of list) {
    const d = byRef.get(e.ref)
    if (!d) continue
    const k = `${d.kind}:${d.key}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push(toHit({ doc: d, tier: 'id' }))
    if (out.length >= RECENT_LIMIT) break
  }
  return out
}

/** 记录访问时用的 ref：中栏打开终端（会话名）。 */
export const terminalRef = (sessionName: string): string => `term:${sessionName}`
