import type { Task, TaskStatus } from '../../shared/types'

export const WORKER_ROLE_RE = /^worker-[1-9]\d*$/

/** 有这些状态任务的 worker 不能删除。 */
export const UNFINISHED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['claimed', 'in_progress', 'review', 'rejected'])

/**
 * 下一个 worker 角色名：现有最大编号 + 1。
 * 不回填空缺编号：已删除 worker 的 worktree 与分支会保留，复用旧编号会接管它们。
 */
export function nextWorkerRole(roles: readonly string[]): string {
  let max = 0
  for (const r of roles) {
    if (WORKER_ROLE_RE.test(r)) max = Math.max(max, Number(r.slice('worker-'.length)))
  }
  return `worker-${max + 1}`
}

/** 该会话名名下尚未完成的任务。 */
export function unfinishedTasksOf(tasks: readonly Task[], sessionName: string): Task[] {
  return tasks.filter((t) => t.assignee === sessionName && UNFINISHED_TASK_STATUSES.has(t.status))
}
