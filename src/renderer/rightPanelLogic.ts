import type { Task } from '@shared/types'
import { taskStage } from '@shared/release'
import { sortOpenTasks } from './taskRowLogic'

export type SectionKey = 'discussions' | 'tasks' | 'doneTasks' | 'pending' | 'archivedDiscussions' | 'git' | 'artifacts'

/** 默认折叠状态：已完成任务默认收起，其余分段默认展开。 */
export const DEFAULT_COLLAPSED: Record<SectionKey, boolean> = { discussions: false, tasks: false, doneTasks: true, pending: false, archivedDiscussions: true, git: true, artifacts: false }

/** 解析 localStorage 中保存的折叠状态；缺失 / 类型不对的字段回退默认值，损坏的 JSON 用默认值。 */
export function parseCollapsed(raw: string | null): Record<SectionKey, boolean> {
  if (!raw) return { ...DEFAULT_COLLAPSED }
  try {
    const p: unknown = JSON.parse(raw)
    if (typeof p !== 'object' || p === null) return { ...DEFAULT_COLLAPSED }
    const o = p as Partial<Record<SectionKey, unknown>>
    const pick = (k: SectionKey): boolean => (typeof o[k] === 'boolean' ? o[k] : DEFAULT_COLLAPSED[k])
    return { discussions: pick('discussions'), tasks: pick('tasks'), doneTasks: pick('doneTasks'), pending: pick('pending'), archivedDiscussions: pick('archivedDiscussions'), git: pick('git'), artifacts: pick('artifacts') }
  } catch {
    return { ...DEFAULT_COLLAPSED }
  }
}

/** 合并时间（毫秒）：mergedAt，旧任务没有时退回 updatedAt。 */
export const mergedTimeOf = (t: Task): number => {
  const ms = Date.parse(t.mergedAt ?? t.updatedAt)
  return Number.isFinite(ms) ? ms : 0
}

/**
 * 任务拆成三组（TK-67 / TK-159 / TK-194 / TK-200）：未收尾（按 sortOpenTasks 的状态档排序，挂起排在最后）、
 * 待发布（设置了发布分支的 merged，按合并时间倒序）、已完成（released / done / cancelled，以及没设置发布分支时的 merged，按更新时间倒序）。不修改入参。
 */
export function splitTasks(tasks: Task[], now: number, hasRelease = false): { open: Task[]; pending: Task[]; done: Task[] } {
  const stage = (t: Task): ReturnType<typeof taskStage> => taskStage(t, hasRelease)
  return {
    // 按状态档排序（需要关注 → 执行中 → 待合并 → 待派单 → 已暂停 → 挂起），同档按优先级、任务号倒序（TK-200）
    open: sortOpenTasks(tasks.filter((t) => stage(t) === 'open'), now),
    pending: tasks.filter((t) => stage(t) === 'pending').sort((a, b) => mergedTimeOf(b) - mergedTimeOf(a) || b.id.localeCompare(a.id)),
    done: tasks.filter((t) => stage(t) === 'done').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  }
}

/** 已完成组每次最多显示的条数，其余点“显示更多”（TK-200）。 */
export const DONE_PAGE_SIZE = 20

/** 取前 limit 条，并给出剩余条数。 */
export function pageSlice<T>(items: readonly T[], limit: number): { shown: T[]; rest: number } {
  return { shown: items.slice(0, limit), rest: Math.max(0, items.length - limit) }
}
