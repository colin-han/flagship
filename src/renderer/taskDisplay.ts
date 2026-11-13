import type { SessionRuntime, Task, TaskStatus } from '@shared/types'
import { TASK_STATUS_LABEL } from './components/labels'

/**
 * 界面上展示的任务状态（仅显示层，不改数据）：历史数据里的 `claimed`（已认领、未开始）——
 * 只要负责人会话正在忙碌，就按"执行中"显示（认领后直接开干、没更新状态的旧任务）。
 */
export function displayStatus(task: Pick<Task, 'status' | 'assignee'>, sessions: readonly Pick<SessionRuntime, 'name' | 'status'>[]): TaskStatus {
  if (task.status === 'claimed' && task.assignee && sessions.some((s) => s.name === task.assignee && s.status === 'busy')) return 'in_progress'
  return task.status
}

export const statusLabel = (status: TaskStatus): string => TASK_STATUS_LABEL[status]
