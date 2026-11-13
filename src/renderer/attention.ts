import type { Discussion, Task, TaskStatus } from '@shared/types'

const DISCUSSION_RANK: Record<Discussion['status'], number> = { 'needs-user': 0, discussing: 1, settled: 2 }

const TASK_RANK: Record<TaskStatus, number> = {
  rejected: 0,
  review: 0,
  in_progress: 1,
  claimed: 2,
  todo: 3,
  merged: 4,
  cancelled: 4
}

const PRIORITY_RANK: Record<Task['priority'], number> = { P0: 0, P1: 1, P2: 2 }

/** needs-user 置顶，其次 discussing，settled 在后；同组按 updatedAt 倒序。不修改入参。 */
export function sortDiscussions(ds: Discussion[]): Discussion[] {
  return [...ds].sort(
    (a, b) => DISCUSSION_RANK[a.status] - DISCUSSION_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt)
  )
}

/** 关注组（rejected/review）置顶，其次 in_progress、claimed、todo，merged/cancelled 最后；同组按优先级再按创建时间。不修改入参。 */
export function sortTasks(ts: Task[]): Task[] {
  return [...ts].sort(
    (a, b) =>
      TASK_RANK[a.status] - TASK_RANK[b.status] ||
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      a.createdAt.localeCompare(b.createdAt)
  )
}

export function isAttention(item: Discussion | Task): boolean {
  return 'subscribers' in item ? item.status === 'needs-user' : item.status === 'rejected' || item.status === 'review'
}

export function isTaskDone(t: Task): boolean {
  return t.status === 'merged' || t.status === 'cancelled'
}
