import type { ConfigTarget, Discussion, Phase, Scheduler, SessionRuntime, Task } from '@shared/types'
import { canComment } from '@shared/comments'
import { sortPhases } from '@shared/phases'
import type { MentionObjectKind } from '@shared/mentionObject'
import type { WatcherView } from '@shared/watcher'
import { roleGroup } from '@shared/roles'
import type { SessionConfig } from '@shared/types'
import { searchKeysOf } from './workerNames'
import { workerRef } from '@shared/workerIdentity'

export interface MentionTrigger {
  /** `@` 在文本中的下标 */
  start: number
  /** `@` 之后、光标之前已输入的查询串 */
  query: string
}

/** 光标前是否处于"@查询"中：`@` 须在行首或空白之后，其后到光标只含角色名 / 编号 / 标题字符（大小写不限、含中文）。邮箱样式 `a@b` 不触发。 */
export function mentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret)
  const m = /(^|\s)@([a-zA-Z0-9_\u4e00-\u9fff-]*)$/.exec(before)
  if (!m) return null
  return { start: before.length - m[2].length - 1, query: m[2] }
}

/** 候选分组：会话 / Watcher / Scheduler（@ 后两者时消息交给 architect 调整它们，TK-149） */
export type MentionKind = 'session' | ConfigTarget['kind'] | MentionObjectKind

/** 每个对象分组最多列出的候选数 */
export const MAX_PER_OBJECT_GROUP = 8

export const MENTION_GROUP_LABEL: Record<MentionKind, string> = { session: '会话', watcher: 'Watcher', scheduler: 'Scheduler', discussion: '讨论', task: '任务', phase: '阶段' }

export interface MentionCandidate {
  kind: MentionKind
  role: string
  name: string
  status: SessionRuntime['status']
  /** 附加说明（如 worker 档位） */
  summary?: string
  /** 对象候选（讨论 / 任务 / 阶段）的标题，参与模糊匹配 */
  title?: string
  /** 会话的显示名与 `W-n`（D-56）：列表主文本用显示名、弱标签用 W-n，搜索也匹配二者；插入的仍是内部角色名 */
  display?: string
  ref?: string
  keys?: string[]
  /** 不可选（如留言已关闭的任务）：灰显，附 summary 说明 */
  disabled?: boolean
}

export interface MentionObjects {
  discussions?: readonly Discussion[]
  tasks?: readonly Task[]
  phases?: readonly Phase[]
}

const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0
const TASK_FINISHED: ReadonlySet<Task['status']> = new Set(['merged', 'released', 'done', 'cancelled'])

/** 对象候选：讨论（进行中在前、已定论在后）、任务（未收尾在前）、阶段（进行中 / 未来期在前）；组内编号大的在前。 */
export function objectCandidates(o: MentionObjects): MentionCandidate[] {
  const out: MentionCandidate[] = []
  const byNum = <T extends { id: string }>(a: T, b: T): number => num(b.id) - num(a.id)
  const ds = [...(o.discussions ?? [])].sort(byNum)
  for (const d of [...ds.filter((x) => x.status !== 'settled'), ...ds.filter((x) => x.status === 'settled')]) {
    out.push({ kind: 'discussion', role: d.id, name: d.id, status: 'offline', title: d.title, summary: d.title })
  }
  const ts = [...(o.tasks ?? [])].sort(byNum)
  for (const t of [...ts.filter((x) => !TASK_FINISHED.has(x.status)), ...ts.filter((x) => TASK_FINISHED.has(x.status))]) {
    const closed = !canComment(t.status)
    out.push({ kind: 'task', role: t.id, name: t.id, status: 'offline', title: t.title, summary: closed ? `${t.title}（留言已关闭）` : t.title, ...(closed ? { disabled: true } : {}) })
  }
  const ps = sortPhases(o.phases ?? [])
  for (const p of [...ps.filter((x) => x.status === 'active' || x.status === 'planned'), ...ps.filter((x) => x.status !== 'active' && x.status !== 'planned')]) {
    out.push({ kind: 'phase', role: p.id, name: p.id, status: 'offline', title: p.title, summary: p.title })
  }
  return out
}

/**
 * 候选列表：会话组（不含 watcher 对应的会话，避免同一个 watcher 出现两次）+ Watcher 组 + Scheduler 组（已归档的不列）。
 * watcherRoles：未归档与已归档 watcher 的会话角色名；watchers / schedulers 为各自的列表。
 */
export function toCandidates(
  sessions: SessionRuntime[],
  summaries: Readonly<Record<string, string | undefined>>,
  watchers: readonly WatcherView[] = [],
  schedulers: readonly Scheduler[] = [],
  objects: MentionObjects = {},
  configs: readonly SessionConfig[] = []
): MentionCandidate[] {
  const watcherNames = new Set(watchers.map((w) => w.name))
  const out: MentionCandidate[] = sessions
    .filter((s) => !watcherNames.has(s.role))
    .map((s) => {
      const summary = summaries[s.role]
      const cfg = configs.find((c) => c.role === s.role)
      const id = cfg?.workerId
      return {
        kind: 'session' as const,
        role: s.role,
        name: s.name,
        status: s.status,
        ...(summary ? { summary } : {}),
        ...(cfg && id !== undefined ? { display: cfg.displayName || workerRef(id), ...(cfg.displayName ? { ref: workerRef(id) } : {}), keys: searchKeysOf(cfg) } : {})
      }
    })
  for (const w of watchers.filter((x) => !x.config.archived).sort((a, b) => a.name.localeCompare(b.name))) {
    out.push({ kind: 'watcher', role: w.name, name: w.sessionName, status: sessions.find((s) => s.role === w.name)?.status ?? 'offline', summary: '交 architect 调整' })
  }
  for (const s of schedulers.filter((x) => !x.archived)) {
    out.push({ kind: 'scheduler', role: s.name, name: s.id, status: 'offline', summary: `${s.id} · 交 architect 调整` })
  }
  out.push(...objectCandidates(objects))
  return out
}

const KIND_RANK: Record<MentionKind, number> = { session: 0, watcher: 1, scheduler: 2, discussion: 3, task: 4, phase: 5 }

/** 过滤并排序：先按分组（会话 → Watcher → Scheduler）；组内前缀匹配先于子串匹配；会话里 worker 在前、infra 在后，其余保持原顺序。 */
export function filterCandidates(all: MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.toLowerCase()
  const rank = (c: MentionCandidate): number | null => {
    const r = c.role.toLowerCase()
    if (r.startsWith(q)) return 0
    if (r.includes(q)) return 1
    if (c.keys?.some((k) => k.startsWith(q))) return 1
    if (c.keys?.some((k) => k.includes(q))) return 2
    return c.title?.toLowerCase().includes(q) ? 2 : null
  }
  const seen: Partial<Record<MentionKind, number>> = {}
  return all
    .map((c, i) => ({ c, i, r: rank(c) }))
    .filter((x): x is { c: MentionCandidate; i: number; r: number } => x.r !== null)
    .sort((a, b) => {
      const kind = KIND_RANK[a.c.kind] - KIND_RANK[b.c.kind]
      if (kind !== 0) return kind
      const g = a.c.kind === 'session' ? Number(roleGroup(a.c.role) === 'infra') - Number(roleGroup(b.c.role) === 'infra') : 0
      return g || a.r - b.r || a.i - b.i
    })
    .filter((x) => {
      if (x.c.kind !== 'discussion' && x.c.kind !== 'task' && x.c.kind !== 'phase') return true
      seen[x.c.kind] = (seen[x.c.kind] ?? 0) + 1
      return seen[x.c.kind] as number <= MAX_PER_OBJECT_GROUP
    })
    .map((x) => x.c)
}

/** 选中对象后删掉触发处的 `@查询`（目标以标签显示在输入框上方，不留在正文里），返回新文本与光标。 */
export function removeMention(text: string, caret: number, trigger: MentionTrigger): { text: string; caret: number } {
  const after = text.slice(caret).replace(/^ /, '')
  return { text: text.slice(0, trigger.start) + after, caret: trigger.start }
}

/** 把触发处的 `@查询` 替换为 `@<角色名> `，返回新文本与新光标位置。 */
export function applyMention(text: string, caret: number, trigger: MentionTrigger, role: string): { text: string; caret: number } {
  const insert = `@${role} `
  const next = text.slice(0, trigger.start) + insert + text.slice(caret)
  return { text: next, caret: trigger.start + insert.length }
}
