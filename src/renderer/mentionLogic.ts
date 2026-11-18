import type { ConfigTarget, Scheduler, SessionRuntime } from '@shared/types'
import type { WatcherView } from '@shared/watcher'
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

/** 候选分组：会话 / Watcher / Scheduler（@ 后两者时消息交给 architect 调整它们，TK-149） */
export type MentionKind = 'session' | ConfigTarget['kind']

export const MENTION_GROUP_LABEL: Record<MentionKind, string> = { session: '会话', watcher: 'Watcher', scheduler: 'Scheduler' }

export interface MentionCandidate {
  kind: MentionKind
  role: string
  name: string
  status: SessionRuntime['status']
  /** worker 的 taskFilter 首行摘要 */
  summary?: string
}

/**
 * 候选列表：会话组（不含 watcher 对应的会话，避免同一个 watcher 出现两次）+ Watcher 组 + Scheduler 组（已归档的不列）。
 * watcherRoles：未归档与已归档 watcher 的会话角色名；watchers / schedulers 为各自的列表。
 */
export function toCandidates(
  sessions: SessionRuntime[],
  taskFilters: Readonly<Record<string, string | undefined>>,
  watchers: readonly WatcherView[] = [],
  schedulers: readonly Scheduler[] = []
): MentionCandidate[] {
  const watcherNames = new Set(watchers.map((w) => w.name))
  const out: MentionCandidate[] = sessions
    .filter((s) => !watcherNames.has(s.role))
    .map((s) => {
      const summary = taskFilterSummary(taskFilters[s.role])
      return { kind: 'session' as const, role: s.role, name: s.name, status: s.status, ...(summary ? { summary } : {}) }
    })
  for (const w of watchers.filter((x) => !x.config.archived).sort((a, b) => a.name.localeCompare(b.name))) {
    out.push({ kind: 'watcher', role: w.name, name: w.sessionName, status: sessions.find((s) => s.role === w.name)?.status ?? 'offline', summary: '交 architect 调整' })
  }
  for (const s of schedulers.filter((x) => !x.archived)) {
    out.push({ kind: 'scheduler', role: s.name, name: s.id, status: 'offline', summary: `${s.id} · 交 architect 调整` })
  }
  return out
}

const KIND_RANK: Record<MentionKind, number> = { session: 0, watcher: 1, scheduler: 2 }

/** 过滤并排序：先按分组（会话 → Watcher → Scheduler）；组内前缀匹配先于子串匹配；会话里 worker 在前、infra 在后，其余保持原顺序。 */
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
      const kind = KIND_RANK[a.c.kind] - KIND_RANK[b.c.kind]
      if (kind !== 0) return kind
      const g = a.c.kind === 'session' ? Number(roleGroup(a.c.role) === 'infra') - Number(roleGroup(b.c.role) === 'infra') : 0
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
