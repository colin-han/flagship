/**
 * 写着「还要等的事」（blockedOn.reason）的挂起什么时候请 Architect 核对（D-150）：
 * - 其他条件（前置任务、讨论、资源）都满足了：这一次满足通知一次；
 * - 只写了原因：超过 3 天没有变化提醒，之后每 3 天最多一次。
 * 通知过的记号存在任务里，app 重启不重复。
 */
import { waitingFor, waitingStatus } from '@flagship/board-core'
import { isResourceReason } from '../../shared/taskWait'
import type { Discussion, Task } from '../../shared/types'

export const REASON_STALE_MS = 3 * 24 * 60 * 60_000
/** blockedOn.noted 里的记号：条件满足已经请 Architect 核对过 */
export const REASON_ASKED = 'reason-asked'

export type ReasonCheck = { task: Task; why: 'satisfied' | 'stale' }

export function planReasonChecks(tasks: readonly Task[], discussions: readonly Pick<Discussion, 'id' | 'status'>[], now: number, resourcesReady: (t: Task) => boolean): ReasonCheck[] {
  return tasks.flatMap((task): ReasonCheck[] => {
    const reason = task.status === 'blocked' ? task.blockedOn?.reason : undefined
    if (!reason || isResourceReason(reason)) return []
    const w = waitingFor(task)
    if (w.tasks.length === 0 && w.discussions.length === 0 && w.resources.length === 0) {
      const since = Math.max(Date.parse(task.updatedAt), Date.parse(task.blockedOn?.checkedAt ?? task.updatedAt))
      return now - since >= REASON_STALE_MS ? [{ task, why: 'stale' }] : []
    }
    if (task.blockedOn?.noted?.includes(REASON_ASKED)) return []
    const st = waitingStatus(task, tasks, discussions)
    return st.pendingTasks.length === 0 && st.pendingDiscussions.length === 0 && resourcesReady(task) ? [{ task, why: 'satisfied' }] : []
  })
}
