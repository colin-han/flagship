import { DEFAULT_WORKER_RE } from '../../shared/roles'
import type { SessionConfig, Task, TaskStatus } from '../../shared/types'

/** 默认命名 `worker-N` 的角色。 */
export const WORKER_ROLE_RE = DEFAULT_WORKER_RE

export interface SessionPatch {
  model?: string
  envProfile?: string
  /** worker 取任务的过滤说明；空字符串 = 清除（变回通用 worker） */
  taskFilter?: string
  /** context 上限（tokens）；null = 清除（不限制） */
  contextLimit?: number | null
}

/** 把修改应用到会话配置（不修改入参）：taskFilter 去首尾空白，空则移除该字段。 */
export function applySessionPatch(s: SessionConfig, patch: SessionPatch): SessionConfig {
  const next: SessionConfig = {
    ...s,
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.envProfile !== undefined ? { envProfile: patch.envProfile } : {})
  }
  if (patch.taskFilter !== undefined) {
    const f = patch.taskFilter.trim()
    if (f === '') delete next.taskFilter
    else next.taskFilter = f
  }
  if (patch.contextLimit === null) delete next.contextLimit
  else if (patch.contextLimit !== undefined) next.contextLimit = patch.contextLimit
  return next
}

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

/** 该会话名名下尚未完成的任务：已认领但没做完的，以及指定给它、还没人认领的（删掉它会让后者没人能认领）。 */
export function unfinishedTasksOf(tasks: readonly Task[], sessionName: string): Task[] {
  return tasks.filter(
    (t) => (t.assignee === sessionName && UNFINISHED_TASK_STATUSES.has(t.status)) || (t.worker === sessionName && t.status === 'todo')
  )
}
