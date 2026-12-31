import { assertTransition } from '@flagship/board-core'
import type { Task, TaskStatus } from '../../shared/types'

/**
 * 任务状态的唯一修改入口（TK-732）：按迁移表校验，并执行跟着状态走的动作。
 * 进展记录和事件由调用方写（各处要说的话不同）。
 */

/** 清空负责人，记下原负责人和释放时间（优先派回给他）。 */
export function unassign(doc: Task, now: Date): void {
  if (doc.assignee) {
    doc.lastAssignee = doc.assignee
    doc.unassignedAt = now.toISOString()
  }
  delete doc.assignee
  delete doc.dispatchedAt
  delete doc.confirmedAt
  delete doc.selfAssigned
}

/** by: 'app' = app 自己的动作，可以走 APP_TRANSITIONS。状态不变时什么都不做。 */
export function setTaskStatus(doc: Task, to: TaskStatus, now: Date, by?: 'app'): void {
  const from = doc.status
  if (to === from) return
  assertTransition(doc, to, by)
  doc.status = to
  if (from === 'blocked') delete doc.blockedOn
  if (to === 'todo' || to === 'blocked') unassign(doc, now)
  if (to === 'review') doc.reviewed = true
  if (to === 'rejected') doc.rejectionCount = (doc.rejectionCount ?? 0) + 1
  if (to === 'merged') {
    delete doc.rejectionCount
    doc.mergedAt = now.toISOString()
  }
  if (to === 'released') {
    doc.releasedAt = now.toISOString()
    delete doc.mergeUnknown
  }
}
