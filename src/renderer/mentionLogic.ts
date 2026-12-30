import { WAITING_LABEL } from '@shared/taskWait'
import { rowWait, type WaitOf } from './taskRowLogic'
import type { ConfigTarget, Discussion, Phase, Scheduler, SessionRuntime, Task } from '@shared/types'
import { canComment, PHASE_STATUS_LABEL, sortPhases, IN_MAIN_LABEL, unmergedToMain } from '@flagship/board-core'
import type { RepoFileSearch } from '@shared/discussionRepo'
import type { MentionObjectKind } from '@shared/mentionObject'
import type { MonitorView } from '@shared/monitor'
import { roleGroup } from '@shared/roles'
import type { SessionConfig } from '@shared/types'
import { searchKeysOf } from './workerNames'
import { workerRef } from '@shared/workerIdentity'
import { monitorRef } from '@shared/monitorIdentity'
import { cronToText } from './schedulerLogic'
import { DISCUSSION_STATUS_LABEL, TASK_STATUS_LABEL } from './components/labels'

export interface MentionTrigger {
  /** `@` 在文本中的下标 */
  start: number
  /** `@` 之后、光标之前已输入的查询串 */
  query: string
}

/** 光标前是否处于"@查询"中：`@` 须在行首或空白之后，其后到光标只含角色名 / 编号 / 标题字符（大小写不限、含中文）。邮箱样式 `a@b` 不触发。 */
export function mentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret)
  // 查询串含 `/` 与 `.`：@ 文件补全按路径输入（D-74）
  const m = /(^|\s)@([a-zA-Z0-9_\u4e00-\u9fff./-]*)$/.exec(before)
  if (!m) return null
  return { start: before.length - m[2].length - 1, query: m[2] }
}

/** 候选分组：会话 / Monitor / Scheduler（@ 后两者时消息交给 architect 调整它们，TK-149） */
export type MentionKind = 'session' | ConfigTarget['kind'] | MentionObjectKind

/** 每个对象分组最多列出的候选数 */
export const MAX_PER_OBJECT_GROUP = 8

export const MENTION_GROUP_LABEL: Record<MentionKind, string> = { session: '会话', monitor: 'Monitor', scheduler: 'Scheduler', discussion: '讨论', task: '任务', phase: '阶段', file: '文件' }

export interface MentionCandidate {
  kind: MentionKind
  role: string
  name: string
  status: SessionRuntime['status']
  /** 附加说明（如 worker 档位） */
  summary?: string
  /** 对象候选（讨论 / 任务 / 阶段）的标题，参与模糊匹配 */
  title?: string
  /** 显示名与编号（`W-n` / `M-n` / `S-n` / `D-n` / `TK-n` / `P-n`，D-56、TK-294）：列表按 `显示名 (编号) - 描述` 显示，搜索匹配三者；选中后插入标签 `@显示名 (编号)`，提交时序列化为 `@编号`。infra 会话没有编号，只用角色名 */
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
  /** 任务的等待状态 */
  waitOf?: WaitOf
}

const STATUS_TEXT: Record<SessionRuntime['status'], string> = { busy: '忙碌', idle: '空闲', waiting: '等待中', offline: '离线', starting: '启动中', failed: '失败', dormant: '休眠' }
/** 内置 infra 角色的职责一句话（没有编号，描述写职责）。 */
const ROLE_DUTY: Record<string, string> = {
  triage: '分诊用户输入，转发给合适的会话',
  reviewer: '合并任务分支',
  'task-manager': '任务看板管理',
  architect: '需求讨论与任务拆解'
}

/** 会话候选的描述：infra 写职责；worker / architect 写档位（或 architect 的职责）与当前状态。 */
function sessionDescription(tier: string | undefined, status: SessionRuntime['status'], role: string): string {
  const first = tier ?? (role === 'architect' ? ROLE_DUTY.architect : roleGroup(role) === 'infra' ? ROLE_DUTY[role] : undefined)
  return [first, STATUS_TEXT[status]].filter((x): x is string => !!x).join(' · ')
}

const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0
const TASK_FINISHED: ReadonlySet<Task['status']> = new Set(['merged', 'released', 'done', 'cancelled'])

/** 对象候选：讨论（进行中在前、已定论在后）、任务（未收尾在前）、阶段（进行中 / 未来期在前）；组内编号大的在前。 */
export function objectCandidates(o: MentionObjects): MentionCandidate[] {
  const out: MentionCandidate[] = []
  const byNum = <T extends { id: string }>(a: T, b: T): number => num(b.id) - num(a.id)
  const ds = [...(o.discussions ?? [])].sort(byNum)
  for (const d of [...ds.filter((x) => x.status !== 'settled' && x.status !== 'closed'), ...ds.filter((x) => x.status === 'settled' || x.status === 'closed')]) {
    out.push({ kind: 'discussion', role: d.id, name: d.id, status: 'offline', title: d.title, display: d.title, ref: d.id, summary: DISCUSSION_STATUS_LABEL[d.status] })
  }
  const ts = [...(o.tasks ?? [])].sort(byNum)
  for (const t of [...ts.filter((x) => !TASK_FINISHED.has(x.status)), ...ts.filter((x) => TASK_FINISHED.has(x.status))]) {
    const closed = !canComment(t.status)
    const status = unmergedToMain(t, ts) ? IN_MAIN_LABEL : rowWait(t, o.waitOf?.(t)) ? WAITING_LABEL : TASK_STATUS_LABEL[t.status]
    const owner = t.parentId === undefined ? status : `${t.parentId} 的子任务 · ${status}`
    out.push({ kind: 'task', role: t.id, name: t.id, status: 'offline', title: t.title, display: t.title, ref: t.id, summary: closed ? `${owner}（留言已关闭）` : owner, ...(closed ? { disabled: true } : {}) })
  }
  const ps = sortPhases(o.phases ?? [])
  for (const p of [...ps.filter((x) => x.status === 'active' || x.status === 'planned'), ...ps.filter((x) => x.status !== 'active' && x.status !== 'planned')]) {
    out.push({ kind: 'phase', role: p.id, name: p.id, status: 'offline', title: p.title, display: p.title, ref: p.id, summary: PHASE_STATUS_LABEL[p.status] })
  }
  return out
}

/**
 * 候选列表：会话组（不含 Monitor 对应的会话，避免同一个 Monitor 出现两次）+ Monitor 组 + Scheduler 组（已归档的不列）。
 * monitorRoles：未归档与已归档 Monitor 的会话角色名；monitors / schedulers 为各自的列表。
 */
export function toCandidates(
  sessions: SessionRuntime[],
  summaries: Readonly<Record<string, string | undefined>>,
  monitors: readonly MonitorView[] = [],
  schedulers: readonly Scheduler[] = [],
  objects: MentionObjects = {},
  configs: readonly SessionConfig[] = []
): MentionCandidate[] {
  const monitorNames = new Set(monitors.map((w) => w.name))
  const out: MentionCandidate[] = sessions
    .filter((s) => !monitorNames.has(s.role))
    .map((s) => {
      const summary = summaries[s.role]
      const cfg = configs.find((c) => c.role === s.role)
      const id = cfg?.workerId
      return {
        kind: 'session' as const,
        role: s.role,
        name: s.name,
        status: s.status,
        summary: sessionDescription(summary, s.status, s.role),
        ...(cfg && id !== undefined ? { display: cfg.displayName || workerRef(id), ref: workerRef(id), keys: searchKeysOf(cfg) } : {})
      }
    })
  for (const w of monitors.filter((x) => !x.config.archived).sort((a, b) => a.name.localeCompare(b.name))) {
    out.push({ kind: 'monitor', role: w.name, name: w.sessionName, status: sessions.find((s) => s.role === w.name)?.status ?? 'offline', summary: w.summary || '交 architect 调整', ...(w.config.monitorId !== undefined ? { display: w.config.displayName || monitorRef(w.config.monitorId), ref: monitorRef(w.config.monitorId) } : {}) })
  }
  for (const s of schedulers.filter((x) => !x.archived)) {
    out.push({ kind: 'scheduler', role: s.name, name: s.id, status: 'offline', display: s.name || s.id, ref: s.id, summary: [cronToText(s.cron ?? ''), s.task?.title ?? s.title].filter((x) => x).join(' · ') })
  }
  out.push(...objectCandidates(objects))
  return out
}

const KIND_RANK: Record<MentionKind, number> = { session: 0, monitor: 1, scheduler: 2, discussion: 3, task: 4, phase: 5, file: 6 }

/** 过滤并排序：先按分组（会话 → Monitor → Scheduler）；组内前缀匹配先于子串匹配；会话里 worker 在前、infra 在后，其余保持原顺序。 */
export function filterCandidates(all: MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.toLowerCase()
  const rank = (c: MentionCandidate): number | null => {
    const r = c.role.toLowerCase()
    if (r.startsWith(q)) return 0
    if (r.includes(q)) return 1
    if (c.keys?.some((k) => k.startsWith(q))) return 1
    const ref = c.ref?.toLowerCase()
    const display = c.display?.toLowerCase()
    if (ref?.startsWith(q) || display?.startsWith(q)) return 1
    if (c.keys?.some((k) => k.includes(q)) || ref?.includes(q) || display?.includes(q)) return 2
    return c.title?.toLowerCase().includes(q) || c.summary?.toLowerCase().includes(q) ? 2 : null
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

/** 补全条目的类型标签（TK-37）：md / html 文档，其余文本文件。 */
const fileKindLabel = (kind: string): string => (kind === 'md' || kind === 'html' ? '文档' : '文本')

/** 「新建」项的文案（TK-37）：md / html 是「新建文档」，其余路径是「新建文件」。 */
export const newFileCandidateLabel = (path: string): string => (/\.(md|markdown|html|htm)$/i.test(path) ? `新建文档 ${path}` : `新建文件 ${path}`)

/**
 * 文件候选（D-74 §4）：来自主进程的文件索引搜索，已按匹配度排好序，不再在渲染端过滤。
 * 条目带类型标签（文档 / 文本，TK-37）；已绑定讨论的文件显示 `D-n` 与讨论状态；输入像合法路径但文件不存在时末尾给「新建文档 / 新建文件 <路径>」。
 */
export function fileCandidates(search: RepoFileSearch | null): MentionCandidate[] {
  if (!search) return []
  const out: MentionCandidate[] = search.files.map((f) => ({
    kind: 'file' as const,
    role: f.path,
    name: f.path,
    status: 'offline' as const,
    title: f.path,
    display: f.path,
    ref: f.path,
    summary: [fileKindLabel(f.kind), ...(f.discussion ? [`${f.discussion.id} · ${DISCUSSION_STATUS_LABEL[f.discussion.status]}`] : [])].join(' · ')
  }))
  if (search.create) out.push({ kind: 'file', role: search.create, name: search.create, status: 'offline', title: newFileCandidateLabel(search.create), display: newFileCandidateLabel(search.create), ref: search.create, summary: '创建讨论并绑定该文件' })
  return out
}

/** 选中对象后删掉触发处的 `@查询`（目标以标签显示在输入框上方，不留在正文里），返回新文本与光标。 */
export function removeMention(text: string, caret: number, trigger: MentionTrigger): { text: string; caret: number } {
  const after = text.slice(caret).replace(/^ /, '')
  return { text: text.slice(0, trigger.start) + after, caret: trigger.start }
}

/** 候选的编号（提交时的 `@编号`）：有编号用编号，infra 会话用角色名。 */
export const mentionId = (c: Pick<MentionCandidate, 'ref' | 'role'>): string => c.ref ?? c.role

/** 输入框里的标签文本 `@显示名 (编号)`；显示名与编号相同（没有显示名）或没有编号时只写 `@编号`。 */
export function mentionToken(c: Pick<MentionCandidate, 'ref' | 'role' | 'display'>): string {
  const id = mentionId(c)
  return c.display && c.display !== id ? `@${c.display} (${id})` : `@${id}`
}

/** 把触发处的 `@查询` 替换为标签文本加空格，返回新文本与新光标位置。 */
export function applyMention(text: string, caret: number, trigger: MentionTrigger, token: string): { text: string; caret: number } {
  const insert = `${token.startsWith('@') ? token : `@${token}`} `
  const next = text.slice(0, trigger.start) + insert + text.slice(caret)
  return { text: next, caret: trigger.start + insert.length }
}

/** 标签文本 → 提交文字（`@显示名 (编号)` → `@编号`）的映射表；只含带括号的标签（`@编号` 本身不需要转换）。 */
export function tokenTable(cands: readonly MentionCandidate[]): Map<string, string> {
  const table = new Map<string, string>()
  for (const c of cands) {
    const token = mentionToken(c)
    const id = `@${mentionId(c)}`
    if (token !== id) table.set(token, id)
  }
  return table
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 提交前把文本里的标签序列化成 `@编号`：标签须在行首或空白之后，其后是结尾、空白或常见标点（避免误替换正文里碰巧相同的字符串）。
 * 显示名可含空格、中文与括号，所以按候选表精确匹配（长的优先），不用通用正则猜。
 */
export function serializeMentions(text: string, table: ReadonlyMap<string, string>): string {
  if (table.size === 0) return text
  const tokens = [...table.keys()].sort((a, b) => b.length - a.length).map(escapeRe)
  const re = new RegExp(`(^|\\s)(${tokens.join('|')})(?=$|[\\s,，.。!！?？:：;；)）])`, 'g')
  return text.replace(re, (_m, pre: string, tok: string) => `${pre}${table.get(tok) ?? tok}`)
}

/**
 * 退格整体删除标签：光标紧跟在某个标签之后（标签后没有空格）、且标签前是行首或空白时，返回要删掉的区间；否则 null（走默认的删一个字符）。
 * 标签后带着插入时的空格时，第一次退格只删这个空格，第二次才删整个标签。
 */
export function tokenBeforeCaret(text: string, caret: number, tokens: Iterable<string>): { start: number; end: number } | null {
  const before = text.slice(0, caret)
  for (const t of [...tokens].sort((a, b) => b.length - a.length)) {
    if (!before.endsWith(t)) continue
    const start = before.length - t.length
    if (start === 0 || /\s/.test(before[start - 1])) return { start, end: caret }
  }
  return null
}

/** Markdown 里需要转义的字符（显示名可含任意字符）。 */
const escapeMd = (s: string): string => s.replace(/[\\`*_{}[\]()<>#+!|~]/g, '\\$&')

/**
 * 时间线 / 讨论里渲染用户消息：把 `@W-1` / `@M-1` / `@S-1` 显示成加粗的 `@显示名 (W-1)`，显示名取当前值；
 * 查不到的编号（已删除、不在本项目）和没有显示名（显示名就是编号）的原样保留。
 */
export function decorateMentions(text: string, displayOf: (id: string) => string | undefined): string {
  return text.replace(/(^|\s)@((?:W|M|S)-\d+)(?![\w-])/gi, (m, pre: string, id: string) => {
    const key = id.toUpperCase()
    const d = displayOf(key)
    return d && d !== key ? `${pre}**@${escapeMd(d)} (${key})**` : m
  })
}
