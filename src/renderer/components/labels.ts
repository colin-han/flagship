import type { DiscussionStatus, TaskStatus } from '@shared/types'

export const DISCUSSION_STATUS_LABEL: Record<DiscussionStatus, string> = {
  'needs-user': '待你回复',
  discussing: '讨论中',
  settled: '已定论'
}

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  todo: '待认领',
  claimed: '已认领（未开始）',
  in_progress: '执行中',
  review: '待审查',
  rejected: '被打回',
  merged: '已合并',
  done: '已完成',
  cancelled: '已取消'
}

/** 详情抽屉里的"新增 worker"表单。 */
export const NEW_WORKER_REF = 'new-worker'

/** 详情抽屉里某角色的 memory：`memory:<role>`。 */
export const MEMORY_REF_PREFIX = 'memory:'
export const memoryRef = (role: string): string => `${MEMORY_REF_PREFIX}${role}`

/** 详情抽屉里 Worker 的引用形式：`session:<会话名>`（讨论 `D-n`、任务 `TK-n` 不会与之冲突）。 */
export const WORKER_REF_PREFIX = 'session:'
export const workerRef = (name: string): string => `${WORKER_REF_PREFIX}${name}`
