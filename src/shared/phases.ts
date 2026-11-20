import type { Phase, PhaseStatus, Task } from './types'

/** 任务已收尾的状态：阶段完成判定用（cancelled 也算收尾）。 */
const FINISHED: ReadonlySet<Task['status']> = new Set(['merged', 'released', 'done', 'cancelled'])
/** 任务"完成"的状态：计入阶段的完成数（不含 cancelled）。 */
const COMPLETED: ReadonlySet<Task['status']> = new Set(['merged', 'released', 'done'])

export const PHASE_STATUS_LABEL: Record<PhaseStatus, string> = { planned: '未来期', active: '进行中', done: '已完成', archived: '已归档' }

export const isCompleted = (t: Pick<Task, 'status'>): boolean => COMPLETED.has(t.status)

/**
 * 任务是否被阶段挡住（TK-182）：属于 planned 阶段的任务不派单、不可认领，**P0 例外**。
 * 不指定阶段的任务（"随时"通道）、属于 active / done / archived 阶段的任务、阶段不存在的任务都不受影响。
 */
export function isHeldByPhase(task: Pick<Task, 'phase' | 'priority'>, phases: readonly Pick<Phase, 'id' | 'status'>[] | undefined): boolean {
  if (!task.phase || task.priority === 'P0' || !phases) return false
  return phases.find((p) => p.id === task.phase)?.status === 'planned'
}

/** 当前 active 阶段（同一时间最多一个）。 */
export const activePhase = <T extends Pick<Phase, 'status'>>(phases: readonly T[]): T | undefined => phases.find((p) => p.status === 'active')

/** 阶段排序：order、再按编号。 */
export function sortPhases<T extends Pick<Phase, 'id' | 'order'>>(phases: readonly T[]): T[] {
  const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0
  return [...phases].sort((a, b) => a.order - b.order || num(a.id) - num(b.id))
}

export interface PhaseProgress {
  /** 明确属于该阶段的任务数 */
  total: number
  /** 已收尾（merged / released / done / cancelled）的数量 */
  finished: number
  /** 已完成（不含 cancelled）的数量 */
  completed: number
}

export function phaseProgress(phaseId: string, tasks: readonly Task[]): PhaseProgress {
  const own = tasks.filter((t) => t.phase === phaseId)
  return { total: own.length, finished: own.filter((t) => FINISHED.has(t.status)).length, completed: own.filter((t) => COMPLETED.has(t.status)).length }
}

/** 阶段是否完成：明确属于该阶段的任务全部收尾，且至少有一个任务；"随时"通道的任务不影响判定。 */
export function isPhaseComplete(phaseId: string, tasks: readonly Task[]): boolean {
  const p = phaseProgress(phaseId, tasks)
  return p.total > 0 && p.finished === p.total
}

export interface PhaseSummaryStats {
  phaseId: string
  /** 计划内完成：属于该阶段、已 merged / released / done 的任务 */
  planned: Array<{ id: string; title: string }>
  /** 计划外修复：该阶段期间完成（doneDuringPhase）、且没有指定阶段的任务 */
  unplanned: Array<{ id: string; title: string }>
  plannedCount: number
  unplannedCount: number
  /** 计划外占比（0~1）：计划外 /（计划内 + 计划外）；没有任何完成任务为 0 */
  unplannedRatio: number
  /** 还没收尾的计划内任务（遗留，阶段完成时应移到下一阶段） */
  leftover: Array<{ id: string; title: string }>
}

/** 阶段小结统计（TK-182）：计划内完成 / 计划外修复（数量、列表、占比）与遗留任务。 */
export function phaseSummaryStats(phaseId: string, tasks: readonly Task[]): PhaseSummaryStats {
  const brief = (t: Task): { id: string; title: string } => ({ id: t.id, title: t.title })
  const planned = tasks.filter((t) => t.phase === phaseId && isCompleted(t)).map(brief)
  const unplanned = tasks.filter((t) => t.doneDuringPhase === phaseId && !t.phase && isCompleted(t)).map(brief)
  const leftover = tasks.filter((t) => t.phase === phaseId && !FINISHED.has(t.status)).map(brief)
  const all = planned.length + unplanned.length
  return { phaseId, planned, unplanned, plannedCount: planned.length, unplannedCount: unplanned.length, unplannedRatio: all === 0 ? 0 : unplanned.length / all, leftover }
}

/**
 * 开启 autoAdvance 的阶段任务全部结束时，交给 architect 核对退出标准的事件文本（TK-233）。
 * 不建讨论；architect 核对后达标就切换，否则按原方式 question_to_user。
 */
export function autoAdvanceMessage(phase: Pick<Phase, 'id' | 'title'>, next: Pick<Phase, 'id' | 'title'> | undefined, stats: PhaseSummaryStats): string {
  return [
    `[flagship-event] ${phase.id} 任务已全部结束（已开启自动进入下一阶段），请核对退出标准。`,
    `阶段：${phase.id} ${phase.title}；${next ? `下一阶段：${next.id} ${next.title}` : '没有后续的计划中阶段（达标只需把本阶段标为 done 并通知用户）'}。`,
    '',
    phaseSummaryText(stats),
    '',
    '按 architect 提示词「阶段自动进入」流程：逐条核对 phase_get 里的退出标准并给出证据；全部达成才 phase_update(done, summary) → 同步 roadmap → 挪遗留任务 → 把下一阶段设为 active → message_to_user 附核对表；有任何一条没达成 / 无法验证 / 需要观察，不切换，改用 question_to_user 询问用户。'
  ].join('\n')
}

/** 阶段小结统计的文本（给 architect / 用户看）。 */
export function phaseSummaryText(s: PhaseSummaryStats): string {
  const list = (xs: Array<{ id: string; title: string }>): string => (xs.length === 0 ? '（无）' : xs.map((x) => `- ${x.id} ${x.title}`).join('\n'))
  return [
    `## ${s.phaseId} 阶段统计`,
    `计划内完成 ${s.plannedCount} 个，计划外修复 ${s.unplannedCount} 个（计划外占比 ${Math.round(s.unplannedRatio * 100)}%）`,
    '',
    '### 计划内完成',
    list(s.planned),
    '',
    '### 计划外修复',
    list(s.unplanned),
    '',
    '### 遗留（未收尾的计划内任务）',
    list(s.leftover)
  ].join('\n')
}

/** 文本里提到的任务号（TK-n，按出现顺序去重）。 */
export function mentionedTaskIds(text: string): string[] {
  return [...new Set(text.match(/\bTK-\d+\b/g) ?? [])]
}

/**
 * 阶段正文里提到、却没有归属到该阶段的任务（TK-231）：只看确实存在的任务，按正文出现顺序。
 * 常见成因：先有任务、后建阶段，正文写了任务号却没调用 task_update(phase) / tasks 参数。
 */
export function unassignedMentions<T extends Pick<Task, 'id' | 'phase'>>(phase: Pick<Phase, 'id' | 'goal'>, tasks: readonly T[]): T[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  return mentionedTaskIds(phase.goal)
    .map((id) => byId.get(id))
    .filter((t): t is T => t !== undefined && t.phase !== phase.id)
}
