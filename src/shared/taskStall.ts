import type { Task, TaskStatus } from './types'

/** review 超过此时长未更新视为停滞（reviewer 可能没收到合并请求）。 */
export const STALL_REVIEW_MS = 30 * 60 * 1000
/** in_progress / rejected 超过此时长未更新视为停滞（负责人可能卡住）。 */
export const STALL_ACTIVE_MS = 2 * 60 * 60 * 1000

const STALL_THRESHOLD_MS: Partial<Record<TaskStatus, number>> = {
  review: STALL_REVIEW_MS,
  in_progress: STALL_ACTIVE_MS,
  rejected: STALL_ACTIVE_MS
}

/** 任务自上次更新起经过的毫秒数；停滞则返回该值，否则 undefined。updatedAt 无法解析时视为未停滞。 */
export function stalledForMs(t: Pick<Task, 'status' | 'updatedAt'>, now: number): number | undefined {
  const limit = STALL_THRESHOLD_MS[t.status]
  const updated = Date.parse(t.updatedAt)
  if (limit === undefined || Number.isNaN(updated)) return undefined
  const age = now - updated
  return age > limit ? age : undefined
}
