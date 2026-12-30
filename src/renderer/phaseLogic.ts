import type { Phase, PhaseStatus, Task } from '@shared/types'
import { activePhase, phaseProgress, sortPhases, type PhaseProgress } from '@flagship/board-core'
import { splitTasks } from './rightPanelLogic'
import { noWait, type WaitOf } from './taskRowLogic'

/** 右栏任务分组（TK-183）：随时（没有阶段）→ 当前阶段（展开）→ 未来阶段（折叠）。 */
export interface PhaseTaskGroups {
  /** 随时通道：没有阶段的任务，以及阶段已完成 / 归档 / 不存在的任务（它们不再受阶段约束） */
  anytime: Task[]
  current: { phase: Phase; tasks: Task[]; progress: PhaseProgress } | null
  future: Array<{ phase: Phase; tasks: Task[]; progress: PhaseProgress }>
}

/** 项目没有任何阶段时不分组，界面与引入阶段之前一致。 */
export const hasPhases = (phases: readonly Phase[]): boolean => phases.some((p) => p.status !== 'archived')

/** 把任务按阶段分组；不修改入参。未来阶段按 order 排列，没有任务的未来阶段也保留（标题写 0 个任务）。 */
export function groupTasksByPhase(tasks: readonly Task[], phases: readonly Phase[]): PhaseTaskGroups {
  const byId = new Map(phases.map((p) => [p.id, p]))
  const sorted = sortPhases(phases)
  const ownTasks = (id: string): Task[] => tasks.filter((t) => t.phase === id)
  const anytime = tasks.filter((t) => {
    if (!t.phase) return true
    const p = byId.get(t.phase)
    return p === undefined || p.status === 'done' || p.status === 'archived'
  })
  const cur = activePhase(sorted)
  return {
    anytime,
    current: cur ? { phase: cur, tasks: ownTasks(cur.id), progress: phaseProgress(cur.id, tasks) } : null,
    future: sorted.filter((p) => p.status === 'planned').map((p) => ({ phase: p, tasks: ownTasks(p.id), progress: phaseProgress(p.id, tasks) }))
  }
}

/** 当前阶段组名：`P-2 稳定性`；进度（k/n，含已取消）由组头的计数徽标与进度条显示。 */
export const currentGroupTitle = (p: Phase): string => `${p.id} ${p.title}`

/** 未来阶段组名：`未来期 · P-3 多平台`；任务数由组头计数徽标显示。 */
export const futureGroupTitle = (p: Phase): string => `未来期 · ${p.id} ${p.title}`

/** 进度条百分比（0~100，取整）；没有任务为 0。 */
export const progressPercent = (pr: PhaseProgress): number => (pr.total === 0 ? 0 : Math.round((pr.finished / pr.total) * 100))

/** 上移 / 下移：交换相邻阶段后按位置重排 order，只返回 order 有变化的阶段（避免 order 相同造成的并列）；到头了返回空数组。 */
export function reorderPatches(phases: readonly Phase[], id: string, dir: -1 | 1): Array<{ id: string; order: number }> {
  const sorted = sortPhases(phases)
  const i = sorted.findIndex((p) => p.id === id)
  const j = i + dir
  if (i < 0 || j < 0 || j >= sorted.length) return []
  const next = [...sorted]
  const a = next[i]
  const b = next[j]
  if (!a || !b) return []
  next[i] = b
  next[j] = a
  return next.flatMap((p, idx) => (p.order === idx ? [] : [{ id: p.id, order: idx }]))
}

/** "开始此阶段"：已有其他 active 阶段时不可用，返回原因；可用返回 null。 */
export function startDisabledReason(phase: Phase, phases: readonly Phase[]): string | null {
  if (phase.status !== 'planned') return '只有未来期的阶段可以开始'
  const other = activePhase(phases)
  return other && other.id !== phase.id ? `已有进行中的阶段 ${other.id}「${other.title}」，请先完成它` : null
}

/** 阶段可执行的状态操作（标记完成 / 归档）。 */
export function phaseActions(status: PhaseStatus): { start: boolean; done: boolean; archive: boolean } {
  return { start: status === 'planned', done: status === 'active', archive: status === 'done' || status === 'planned' }
}

/** 当前 active 阶段是否已完成（有任务且全部收尾）；返回它与"下一阶段"（order 靠后的第一个 planned）。 */
export function completionPrompt(tasks: readonly Task[], phases: readonly Phase[]): { phase: Phase; next: Phase | null } | null {
  const cur = activePhase(phases)
  if (!cur) return null
  const pr = phaseProgress(cur.id, tasks)
  if (pr.total === 0 || pr.finished !== pr.total) return null
  const sorted = sortPhases(phases)
  const next = sorted.find((p) => p.status === 'planned' && sorted.indexOf(p) > sorted.indexOf(cur)) ?? sorted.find((p) => p.status === 'planned') ?? null
  return { phase: cur, next }
}

export type TaskPhaseNote = { kind: 'p0'; text: string } | { kind: 'future'; text: string } | null

/** 任务详情里的阶段提示：P0 不受阶段限制；属于未来阶段的非 P0 任务暂不派发，用户点「现在就做」放行过的除外。 */
export function taskPhaseNote(task: Pick<Task, 'phase' | 'priority' | 'phaseReleased'>, phases: readonly Phase[]): TaskPhaseNote {
  if (task.priority === 'P0') return { kind: 'p0', text: 'P0 不受阶段限制' }
  if (task.phase && phases.find((p) => p.id === task.phase)?.status === 'planned') return { kind: 'future', text: task.phaseReleased === task.phase ? '未来期，这个任务已放行' : '未来期，暂不派发' }
  return null
}

/** 任务详情阶段下拉的可选项：随时 + 未归档且未完成的阶段（任务当前所属阶段总在列表里）。 */
export function phaseOptions(phases: readonly Phase[], current: string | undefined): Array<{ value: string; label: string }> {
  const opts = sortPhases(phases)
    .filter((p) => p.id === current || p.status === 'planned' || p.status === 'active')
    .map((p) => ({ value: p.id, label: `${p.id} ${p.title}${p.status === 'planned' ? '（未来期）' : ''}` }))
  return [{ value: '', label: '随时（不属于任何阶段）' }, ...opts]
}

/** 右栏任务区的一个阶段分组（TK-194）：只含未收尾的任务。 */
export interface PhaseSection {
  kind: 'anytime' | 'current' | 'future'
  /** 当前 / 未来阶段的阶段；随时没有 */
  phase?: Phase
  progress?: PhaseProgress
  /** 阶段内全部任务数（含已收尾，未来阶段标题用） */
  total: number
  open: Task[]
}

/**
 * 有阶段时右栏任务区的结构（TK-194）：随时 → 当前阶段 → 各未来阶段，每组只留未收尾任务；
 * 待发布、已完成提到最外层（全部阶段合并，含随时）。显示顺序即 ⌘数字 的编号顺序。
 */
export function phaseSections(tasks: readonly Task[], phases: readonly Phase[], now: number, hasRelease: boolean, waitOf: WaitOf = noWait): { sections: PhaseSection[]; pending: Task[]; done: Task[] } {
  const global = splitTasks([...tasks], now, hasRelease, waitOf)
  const g = groupTasksByPhase(tasks, phases)
  const openOf = (members: readonly Task[]): Task[] => {
    const ids = new Set(members.map((t) => t.id))
    return global.open.filter((t) => ids.has(t.id))
  }
  const sections: PhaseSection[] = [{ kind: 'anytime', total: g.anytime.length, open: openOf(g.anytime) }]
  if (g.current) sections.push({ kind: 'current', phase: g.current.phase, progress: g.current.progress, total: g.current.tasks.length, open: openOf(g.current.tasks) })
  for (const f of g.future) sections.push({ kind: 'future', phase: f.phase, progress: f.progress, total: f.tasks.length, open: openOf(f.tasks) })
  return { sections, pending: global.pending, done: global.done }
}

// ---- Roadmap 面板输入框（TK-233） ----

/** Roadmap 相关的一次往来：用户在面板 / @ 阶段发给 architect 的消息，以及 architect 随后的 message_to_user 回执。 */
export interface RoadmapExchange {
  seq: number
  ts: string
  /** 'Roadmap' 或阶段号 P-n */
  target: string
  text: string
  reply?: { seq: number; ts: string; text: string }
}

const ROADMAP_TARGET_RE = /^(?:Roadmap|P-\d+)$/

/**
 * 从事件流里取最近 limit 条与 Roadmap 有关的往来（入参按 seq 升序）。
 * 回执 = 该消息之后、下一条 Roadmap 消息之前，architect（会话名以 -architect 结尾）的第一条 message_to_user。
 */
export function roadmapExchanges(events: readonly { seq: number; ts: string; actor: string; kind: string; text: string; targetRef?: string }[], limit = 5): RoadmapExchange[] {
  const sent = events.filter((e) => e.kind === 'user_input' && e.targetRef !== undefined && ROADMAP_TARGET_RE.test(e.targetRef))
  const out: RoadmapExchange[] = sent.map((e, i) => {
    const until = sent[i + 1]?.seq ?? Infinity
    const reply = events.find((r) => r.seq > e.seq && r.seq < until && r.kind === 'message_to_user' && r.actor.endsWith('-architect'))
    return { seq: e.seq, ts: e.ts, target: e.targetRef ?? '', text: e.text, ...(reply ? { reply: { seq: reply.seq, ts: reply.ts, text: reply.text } } : {}) }
  })
  return out.slice(-limit)
}

/** 输入框上方的目标提示：选了阶段 →「→ 关于 P-n」，否则「→ 关于 Roadmap」。 */
export const roadmapTargetLabel = (phase: string | undefined): string => (phase ? `→ 关于 ${phase}` : '→ 关于 Roadmap')
