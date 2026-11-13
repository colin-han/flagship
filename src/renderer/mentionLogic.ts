import type { SessionRuntime } from '@shared/types'
import { roleGroup, taskFilterSummary } from '@shared/roles'

export interface MentionTrigger {
  /** `@` 在文本中的下标 */
  start: number
  /** `@` 之后、光标之前已输入的查询串 */
  query: string
}

/** 光标前是否处于"@查询"中：`@` 须在行首或空白之后，其后到光标只含角色名字符。邮箱样式 `a@b` 不触发。 */
export function mentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret)
  const m = /(^|\s)@([a-z0-9-]*)$/.exec(before)
  if (!m) return null
  return { start: before.length - m[2].length - 1, query: m[2] }
}

export interface MentionCandidate {
  role: string
  name: string
  status: SessionRuntime['status']
  /** worker 的 taskFilter 首行摘要 */
  summary?: string
}

export function toCandidates(sessions: SessionRuntime[], taskFilters: Readonly<Record<string, string | undefined>>): MentionCandidate[] {
  return sessions.map((s) => {
    const summary = taskFilterSummary(taskFilters[s.role])
    return { role: s.role, name: s.name, status: s.status, ...(summary ? { summary } : {}) }
  })
}

/** 过滤并排序：前缀匹配先于子串匹配；同级内 worker 组在前、infra 组在后，其余保持原顺序。 */
export function filterCandidates(all: MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.toLowerCase()
  const rank = (c: MentionCandidate): number | null => {
    const r = c.role.toLowerCase()
    if (r.startsWith(q)) return 0
    return r.includes(q) ? 1 : null
  }
  return all
    .map((c, i) => ({ c, i, r: rank(c) }))
    .filter((x): x is { c: MentionCandidate; i: number; r: number } => x.r !== null)
    .sort((a, b) => {
      const g = Number(roleGroup(a.c.role) === 'infra') - Number(roleGroup(b.c.role) === 'infra')
      return g || a.r - b.r || a.i - b.i
    })
    .map((x) => x.c)
}

/** 把触发处的 `@查询` 替换为 `@<角色名> `，返回新文本与新光标位置。 */
export function applyMention(text: string, caret: number, trigger: MentionTrigger, role: string): { text: string; caret: number } {
  const insert = `@${role} `
  const next = text.slice(0, trigger.start) + insert + text.slice(caret)
  return { text: next, caret: trigger.start + insert.length }
}
