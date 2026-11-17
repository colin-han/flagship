/**
 * 讨论正文的结构（boardStore 写入格式）：问题陈述 + `## 讨论记录` + 每条回复
 * `### YYYY-MM-DD HH:mm · 作者` 加正文。这里只解析展示，不改写入格式（TK-113）。
 */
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

/**
 * 解析讨论正文；没有 `## 讨论记录` 标题（格式异常）返回 null，调用方整体按 markdown 渲染兜底。
 * 只认行首、符合"时间 · 作者"的 `###` 行为条目头；代码块里的、正文里普通的 `###` 不切分。
 */
export function parseDiscussionBody(body: string): ParsedDiscussion | null {
  const lines = body.split(/\r?\n/)
  let inFence = false
  let logStart = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (FENCE.test(line)) inFence = !inFence
    if (!inFence && line.trimEnd() === DISCUSSION_LOG_HEADING) {
      logStart = i
      break
    }
  }
  if (logStart < 0) return null
  const question = lines.slice(0, logStart).join('\n').trim()
  const entries: DiscussionEntry[] = []
  let cur: { at: string; author: string; lines: string[] } | null = null
  const flush = (): void => {
    if (cur) entries.push({ at: cur.at, author: cur.author, body: cur.lines.join('\n').trim() })
  }
  inFence = false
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
