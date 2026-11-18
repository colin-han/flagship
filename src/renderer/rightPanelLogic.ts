import type { Task } from '@shared/types'
import { taskStage } from '@shared/release'
import { sortTasks } from './attention'

export type SectionKey = 'discussions' | 'tasks' | 'doneTasks' | 'blockedTasks' | 'pending' | 'archivedDiscussions' | 'git'

/** 默认折叠状态：已完成任务默认收起，其余分段默认展开。 */
export const DEFAULT_COLLAPSED: Record<SectionKey, boolean> = { discussions: false, tasks: false, doneTasks: true, blockedTasks: true, pending: false, archivedDiscussions: true, git: true }

/** 解析 localStorage 中保存的折叠状态；缺失 / 类型不对的字段回退默认值，损坏的 JSON 用默认值。 */
export function parseCollapsed(raw: string | null): Record<SectionKey, boolean> {
  if (!raw) return { ...DEFAULT_COLLAPSED }
  try {
    const p: unknown = JSON.parse(raw)
    if (typeof p !== 'object' || p === null) return { ...DEFAULT_COLLAPSED }
    const o = p as Partial<Record<SectionKey, unknown>>
    const pick = (k: SectionKey): boolean => (typeof o[k] === 'boolean' ? o[k] : DEFAULT_COLLAPSED[k])
    return { discussions: pick('discussions'), tasks: pick('tasks'), doneTasks: pick('doneTasks'), blockedTasks: pick('blockedTasks'), pending: pick('pending'), archivedDiscussions: pick('archivedDiscussions'), git: pick('git') }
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
 * 任务拆成四组（TK-67 / TK-159）：进行中（照常排序，停滞置顶）、挂起（blocked）、待发布（设置了发布分支的 merged，按合并时间倒序）、
 * 已完成（released / done / cancelled，以及没设置发布分支时的 merged，按更新时间倒序）。不修改入参。
 */
export function splitTasks(tasks: Task[], now: number, hasRelease = false): { open: Task[]; blocked: Task[]; pending: Task[]; done: Task[] } {
  const stage = (t: Task): ReturnType<typeof taskStage> => taskStage(t, hasRelease)
  return {
    open: sortTasks(tasks.filter((t) => stage(t) === 'open' && t.status !== 'blocked'), now),
    blocked: sortTasks(tasks.filter((t) => t.status === 'blocked'), now), // 挂起（TK-159）：单独成组，默认折叠
    pending: tasks.filter((t) => stage(t) === 'pending').sort((a, b) => mergedTimeOf(b) - mergedTimeOf(a) || b.id.localeCompare(a.id)),
    done: tasks.filter((t) => stage(t) === 'done').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  }
}
