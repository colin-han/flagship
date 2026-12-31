/**
 * 话题正文的结构（boardStore 写入格式）：正文 + `## 讨论记录` + 每条回复
 * `### YYYY-MM-DD HH:mm · 作者` 加正文。这里只解析展示，不改写入格式（TK-113）。
 */
import type { TopicSource } from './types'

/** 数据文件里的固定标题（讨论记录），改名「话题」后保持原样。 */
export const DISCUSSION_LOG_HEADING = '## 讨论记录'

export interface DiscussionEntry {
  /** 条目头里的时间，本地时间 `YYYY-MM-DD HH:mm` */
  at: string
  author: string
  body: string
}

export interface ParsedDiscussion {
  question: string
  entries: DiscussionEntry[]
}

const ENTRY_HEAD = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · (\S.*?)\s*$/
const FENCE = /^\s*(```|~~~)/

/** `## 讨论记录` 标题所在行（代码块里的不算）；没有返回 -1。 */
function findLogStart(lines: readonly string[]): number {
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (FENCE.test(line)) inFence = !inFence
    if (!inFence && line.trimEnd() === DISCUSSION_LOG_HEADING) return i
  }
  return -1
}

/**
 * 把话题正文切成正文与讨论记录区（`## 讨论记录` 标题起的全部原文，一字不改）；没有标题（格式异常）返回 null。
 * 改正文（TK-131）只能替换 question，log 原样保留。
 */
export function splitDiscussionBody(body: string): { question: string; log: string } | null {
  const lines = body.split(/\r?\n/)
  const logStart = findLogStart(lines)
  if (logStart < 0) return null
  return { question: lines.slice(0, logStart).join('\n').trim(), log: lines.slice(logStart).join('\n') }
}

/** 正文的一个历史版本（被改掉的旧版本，TK-131）。 */
export interface QuestionVersion {
  /** 版本号：被替换掉的那一版（原始正文为 v1） */
  version: number
  /** 这个版本被改掉的时间（ISO） */
  editedAt: string
  /** 改掉它的人（会话名） */
  editedBy: string
  /** 修改原因（即同次追加的讨论记录里的说明） */
  reason: string
  /** 该版本的正文全文；html 正文版本为自动摘要 */
  question: string
  /** 该版本的正文格式（D-73）：缺省 = md；html / text 版本为自动摘要，原文在 history/D-n/v<k>-<时间戳>.topic/ 里 */
  format?: 'md' | 'html' | 'text'
  /** 该版本的来源（D-74，绑定仓库文件的话题）：来自仓库提交 / 草稿 / 已入库 */
  source?: TopicSource
}

/** 修改正文时自动追加的讨论记录正文；界面据此识别更新正文的留言，并取出版本号。 */
export const questionEditedText = (version: number, reason: string): string => `已更新正文（v${version}）：${reason.trim()}`
/** 新留言「已更新正文（v<n>）」，兼容已有数据里的「已更新主题（v<n>）」和「已修改问题陈述（v<n>）」（D-73 前写入的）。 */
const EDITED_RE = /^已(?:更新正文|更新主题|修改问题陈述)（v(\d+)）：/
/** 留言是更新正文的说明时返回新版本号 n，否则 undefined。 */
export const editedVersionOf = (entryBody: string): number | undefined => {
  const m = EDITED_RE.exec(entryBody)
  return m ? Number(m[1]) : undefined
}

/**
 * 解析话题正文；没有 `## 讨论记录` 标题（格式异常）返回 null，调用方整体按 markdown 渲染兜底。
 * 只认行首、符合"时间 · 作者"的 `###` 行为条目头；代码块里的、正文里普通的 `###` 不切分。
 */
export function parseDiscussionBody(body: string): ParsedDiscussion | null {
  const lines = body.split(/\r?\n/)
  const logStart = findLogStart(lines)
  if (logStart < 0) return null
  const question = lines.slice(0, logStart).join('\n').trim()
  const entries: DiscussionEntry[] = []
  let cur: { at: string; author: string; lines: string[] } | null = null
  const flush = (): void => {
    if (cur) entries.push({ at: cur.at, author: cur.author, body: cur.lines.join('\n').trim() })
  }
  let inFence = false
  for (const line of lines.slice(logStart + 1)) {
    if (FENCE.test(line)) inFence = !inFence
    const m = inFence ? null : ENTRY_HEAD.exec(line)
    if (m) {
      flush()
      cur = { at: m[1] as string, author: m[2] as string, lines: [] }
    } else if (cur) cur.lines.push(line)
  }
  flush()
  return { question, entries }
}

/** 是否用户的发言（作者名为 user）。 */
export const isUserAuthor = (author: string): boolean => author === 'user'

/**
 * 打开面板时滚到哪一条：等待用户回答时，是最近一条 agent 的发言（提问）；否则最新一条。
 * 没有条目返回 -1。
 */
export function scrollTargetIndex(entries: readonly DiscussionEntry[], status: string): number {
  if (entries.length === 0) return -1
  if (status === 'needs-user') {
    for (let i = entries.length - 1; i >= 0; i--) if (!isUserAuthor((entries[i] as DiscussionEntry).author)) return i
  }
  return entries.length - 1
}

/** `YYYY-MM-DD HH:mm`（本地时间）→ Date；格式不对返回 undefined。 */
export function parseEntryTime(at: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(at)
  if (!m) return undefined
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
  return Number.isNaN(d.getTime()) ? undefined : d
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前（超过 30 天显示日期）。 */
export function relativeTime(at: string, now: Date): string {
  const d = parseEntryTime(at)
  if (!d) return at
  const min = Math.floor((now.getTime() - d.getTime()) / 60_000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  if (min < 60 * 24) return `${Math.floor(min / 60)} 小时前`
  const days = Math.floor(min / (60 * 24))
  return days <= 30 ? `${days} 天前` : at.slice(0, 10)
}

/** 默认展开的记录：最后一条，以及当前等待用户回答的 agent 提问（scrollTargetIndex 指向的那条）。其余中间记录默认折叠。 */
export function defaultExpanded(entries: readonly DiscussionEntry[], status: string): Set<number> {
  const out = new Set<number>()
  if (entries.length === 0) return out
  out.add(entries.length - 1)
  const t = scrollTargetIndex(entries, status)
  if (t >= 0) out.add(t)
  return out
}

/** 某条是否展开：用户手动切换过的以手动为准，否则按默认集合。 */
export function isEntryExpanded(index: number, defaults: ReadonlySet<number>, overrides: ReadonlyMap<number, boolean>): boolean {
  return overrides.get(index) ?? defaults.has(index)
}

/** 全部展开 / 全部折叠：对现有每一条写手动状态（之后新到的回复仍按默认规则，最后一条自动展开）。 */
export function setAllOverrides(count: number, expanded: boolean): Map<number, boolean> {
  return new Map(Array.from({ length: count }, (_, i) => [i, expanded] as [number, boolean]))
}

/** 折叠时的一行预览：去掉常见 markdown 标记，压成单行，超过 max 字截断加省略号。 */
export function previewText(markdown: string, max = 80): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[`*_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

/** 行级 diff 的一行：same 不变 / add 新增 / del 删除。 */
export interface DiffLine {
  kind: 'same' | 'add' | 'del'
  text: string
}

/** 行级 diff（LCS）：把 before 变成 after；正文很短，O(n·m) 足够。 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split(/\r?\n/)
  const b = after.split(/\r?\n/)
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] as string })
      i++
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ kind: 'del', text: a[i++] as string })
    else out.push({ kind: 'add', text: b[j++] as string })
  }
  while (i < a.length) out.push({ kind: 'del', text: a[i++] as string })
  while (j < b.length) out.push({ kind: 'add', text: b[j++] as string })
  return out
}

/** 正文的一次修改（TK-297）：第 n 次修改把 before 改成 after；n 即被替换版本的版本号（历史版本 v1 → 第 1 次修改）。 */
export interface QuestionRevision {
  n: number
  editedAt: string
  editedBy: string
  reason: string
  before: string
  after: string
  /** 修改后那一版的来源（D-74，绑定仓库文件的话题） */
  afterSource?: TopicSource
  /** 修改前那一版的来源 */
  beforeSource?: TopicSource
}

/**
 * 由历史版本（升序）与当前正文算出每次修改的前后两版，按修改次数升序。
 * 第 k 次修改的「修改后」是下一个历史版本的全文，最后一次修改的「修改后」是当前版本。
 * 历史为空（未修改过 / 还没加载）返回空数组。
 */
export function questionRevisions(history: readonly QuestionVersion[], current: string, currentSource?: TopicSource): QuestionRevision[] {
  const sorted = [...history].sort((a, b) => a.version - b.version)
  return sorted.map((h, k) => {
    const afterSource = k + 1 < sorted.length ? sorted[k + 1]?.source : currentSource
    return { n: h.version, editedAt: h.editedAt, editedBy: h.editedBy, reason: h.reason, before: h.question, after: sorted[k + 1]?.question ?? current, ...(afterSource ? { afterSource } : {}), ...(h.source ? { beforeSource: h.source } : {}) }
  })
}

/** 更新正文的留言（含旧版「已修改问题陈述」）里的原因；不是这种留言返回 undefined。 */
export function questionEditedReason(entryBody: string): string | undefined {
  const m = EDITED_RE.exec(entryBody)
  return m ? entryBody.slice(m[0].length).trim() : undefined
}

/** ISO 时间 → 本地 `MM-DD HH:mm`（修改记录里显示）；解析失败原样返回。 */
export function shortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 行内差异片段：same 不变 / add 新增 / del 删除。 */
export interface DiffPart {
  kind: 'same' | 'add' | 'del'
  text: string
}

/** 差异的一行：same 不变、add 新增整行、del 删除整行、mod 同一行内有改动（parts 标出新增 / 删除的词）。 */
export interface DiffRow {
  kind: 'same' | 'add' | 'del' | 'mod'
  text: string
  parts?: DiffPart[]
}

/** 分词：连续的字母数字 / 空白各成一个词，汉字与其他符号逐字成词。 */
function tokenize(s: string): string[] {
  return s.match(/[A-Za-z0-9_]+|\s+|[一-鿿]|[^\s]/gu) ?? []
}

/** 词级 diff（LCS），相邻同类片段合并；返回的片段拼起来：del 与 same 是旧文，add 与 same 是新文。 */
export function wordDiff(before: string, after: string): DiffPart[] {
  const a = tokenize(before)
  const b = tokenize(after)
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const parts: DiffPart[] = []
  const push = (kind: DiffPart['kind'], text: string): void => {
    const last = parts.at(-1)
    if (last && last.kind === kind) last.text += text
    else parts.push({ kind, text })
  }
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push('same', a[i] as string)
      i++
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) push('del', a[i++] as string)
    else push('add', b[j++] as string)
  }
  while (i < a.length) push('del', a[i++] as string)
  while (j < b.length) push('add', b[j++] as string)
  return parts
}

/** 行内词级 diff 的上限：词数乘积过大时不做（退回整行删除 + 整行新增），避免长文本卡界面。 */
const WORD_DIFF_LIMIT = 40_000
/** 两行至少这么多比例相同才当作「同一行改了几个词」，否则当作整行删除 + 整行新增。 */
const MOD_SIMILARITY = 0.35

/**
 * 「这次改了什么」：行级 diff，再把相邻的「删一行 + 增一行」配成同一行内的词级改动（mod）。
 * 一个版本都没变返回全 same；before 为空串按一个空行处理（同 lineDiff）。
 */
export function diffRows(before: string, after: string): DiffRow[] {
  const lines = lineDiff(before, after)
  const rows: DiffRow[] = []
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] as DiffLine
    if (line.kind === 'same') {
      rows.push({ kind: 'same', text: line.text })
      i++
      continue
    }
    const dels: string[] = []
    const adds: string[] = []
    while (i < lines.length && (lines[i] as DiffLine).kind !== 'same') {
      const l = lines[i++] as DiffLine
      ;(l.kind === 'del' ? dels : adds).push(l.text)
    }
    const used = new Set<number>()
    const paired: Array<DiffRow | undefined> = []
    for (let k = 0; k < Math.min(dels.length, adds.length); k++) {
      const d = dels[k] as string
      const a = adds[k] as string
      if (d.trim() === '' || a.trim() === '' || tokenize(d).length * tokenize(a).length > WORD_DIFF_LIMIT) continue
      const parts = wordDiff(d, a)
      const same = parts.filter((p) => p.kind === 'same').reduce((n, p) => n + p.text.length, 0)
      if (same / Math.max(d.length, a.length) < MOD_SIMILARITY) continue
      paired[k] = { kind: 'mod', text: a, parts }
      used.add(k)
    }
    // 保持阅读顺序：配成 mod 的就地一行；其余的先列删除、再列新增
    for (let k = 0; k < dels.length; k++) {
      if (used.has(k)) rows.push(paired[k] as DiffRow)
      else rows.push({ kind: 'del', text: dels[k] as string })
    }
    for (let k = 0; k < adds.length; k++) if (!used.has(k)) rows.push({ kind: 'add', text: adds[k] as string })
  }
  return rows
}
