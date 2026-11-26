import type { Task } from './types'

/** 概览里「创建的任务」默认显示的条数。 */
export const CREATED_TASKS_VISIBLE = 20

/** scheduler 生成的任务的 createdBy（与 SchedulerService.fire 一致）。 */
export const schedulerOwner = (id: string): string => `scheduler:${id}`

/**
 * 某个对象（scheduler / Monitor）创建的任务，按创建时间倒序（相同时按任务号倒序）。
 * owners 是该对象所有可能的 createdBy：scheduler 为 `scheduler:<S-n>`；
 * Monitor 为当前会话名和内部名——TK-293 迁移（watcher → Monitor）不改会话名与内部名，迁移前建的任务也能匹配。
 */
export function tasksCreatedBy<T extends Pick<Task, 'id' | 'createdBy' | 'createdAt'>>(tasks: readonly T[], owners: readonly string[]): T[] {
  const num = (id: string): number => Number(/(\d+)$/.exec(id)?.[1] ?? 0)
  return tasks
    .filter((t) => owners.includes(t.createdBy))
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || num(b.id) - num(a.id))
}

/** 默认只显示最近 limit 条；showAll 时全部。 */
export function visibleCreatedTasks<T>(list: readonly T[], showAll: boolean, limit: number = CREATED_TASKS_VISIBLE): { shown: T[]; hidden: number } {
  if (showAll || list.length <= limit) return { shown: [...list], hidden: 0 }
  return { shown: list.slice(0, limit), hidden: list.length - limit }
}
