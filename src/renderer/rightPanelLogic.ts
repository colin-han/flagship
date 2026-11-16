import type { Task } from '@shared/types'
import { isTaskDone, sortTasks } from './attention'

export type SectionKey = 'discussions' | 'tasks' | 'workers' | 'doneTasks' | 'git'

/** 默认折叠状态：已完成任务默认收起，其余分段默认展开。 */
export const DEFAULT_COLLAPSED: Record<SectionKey, boolean> = { discussions: false, tasks: false, workers: false, doneTasks: true, git: true }

/** 解析 localStorage 中保存的折叠状态；缺失 / 类型不对的字段回退默认值，损坏的 JSON 用默认值。 */
export function parseCollapsed(raw: string | null): Record<SectionKey, boolean> {
  if (!raw) return { ...DEFAULT_COLLAPSED }
  try {
    const p: unknown = JSON.parse(raw)
    if (typeof p !== 'object' || p === null) return { ...DEFAULT_COLLAPSED }
    const o = p as Partial<Record<SectionKey, unknown>>
    const pick = (k: SectionKey): boolean => (typeof o[k] === 'boolean' ? o[k] : DEFAULT_COLLAPSED[k])
    return { discussions: pick('discussions'), tasks: pick('tasks'), workers: pick('workers'), doneTasks: pick('doneTasks'), git: pick('git') }
  } catch {
    return { ...DEFAULT_COLLAPSED }
  }
}

/**
 * 任务拆成未完成（照常排序，停滞置顶）与已完成（merged / done / cancelled，按更新时间倒序，最近完成的在上）。不修改入参。
 */
export function splitTasks(tasks: Task[], now: number): { open: Task[]; done: Task[] } {
  return {
    open: sortTasks(tasks.filter((t) => !isTaskDone(t)), now),
    done: tasks.filter(isTaskDone).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  }
}
