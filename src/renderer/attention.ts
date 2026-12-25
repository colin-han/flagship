import type { Discussion, SessionRuntime, Task, TaskStatus } from '@shared/types'
import { TASK_STATUS_LABEL } from './components/labels'

const DISCUSSION_RANK: Record<Discussion['status'], number> = { 'needs-user': 0, answered: 1, discussing: 2, settled: 3, closed: 4 }

const TASK_RANK: Record<TaskStatus, number> = {
  rejected: 0,
  review: 0,
  in_progress: 1,
  todo: 3,
  blocked: 3,
  merged: 4,
  released: 4,
  done: 4,
  cancelled: 4
}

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

export function isStalled(t: Task, now: number): boolean {
  return stalledForMs(t, now) !== undefined
}

/** 停滞时长的简短形式：不足 1 小时按分钟（40m），否则按小时（2h）。 */
export function formatStall(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`
}

/** 停滞提示文案（review 给出可能原因）。 */
export function stallHint(t: Task, ms: number, appMerge = false): string {
  const minutes = Math.floor(ms / 60_000)
  const age = minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时`
  return t.status === 'review' ? `待合并已 ${age}无进展，${appMerge ? '原因见左栏「合并」' : 'reviewer 可能未收到合并请求'}` : `${TASK_STATUS_LABEL[t.status]}已 ${age}无进展，负责人可能卡住了`
}

/** 异常会话：失败、离线、环境自检不一致，或巡检发现异常（卡住 / 意外离线 / 集成目录不干净 / MCP 异常）。 */
export function isAbnormalSession(s: SessionRuntime): boolean {
  return s.status === 'failed' || s.status === 'offline' || s.envOk === false || s.alert !== undefined
}

export function countAbnormalSessions(sessions: SessionRuntime[]): number {
  return sessions.filter(isAbnormalSession).length
}

const PRIORITY_RANK: Record<Task['priority'], number> = { P0: 0, P1: 1, P2: 2 }

/** 等待回答（needs-user）置顶，其次已回答（answered）、讨论中（discussing），已定论（settled）、已关闭（closed）在后；同组按 updatedAt 倒序。不修改入参。 */
export function sortDiscussions(ds: Discussion[]): Discussion[] {
  return [...ds].sort(
    (a, b) => DISCUSSION_RANK[a.status] - DISCUSSION_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt)
  )
}

/**
 * 关注组（rejected/review）置顶，其次 in_progress、claimed、todo，merged/cancelled 最后；
 * 同组内（传入 now 时）停滞任务在前，再按优先级、创建时间。不修改入参。
 */
export function sortTasks(ts: Task[], now?: number): Task[] {
  const stalled = (t: Task): number => (now !== undefined && isStalled(t, now) ? 0 : 1)
  return [...ts].sort(
    (a, b) =>
      TASK_RANK[a.status] - TASK_RANK[b.status] ||
      stalled(a) - stalled(b) ||
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      a.createdAt.localeCompare(b.createdAt)
  )
}

/** 打回后超过这个时间没人处理，才用警示色（普通的打回是常规流程，用中性样式）。 */
export const REJECTED_NEGLECT_MS = 30 * 60 * 1000
/** 同一任务连续被打回这么多次（及以上）才用警示色。 */
export const REJECTED_REPEAT_ALERT = 3

/**
 * 打回的例外：只有"连续被打回 3 次以上"或"打回后超过 30 分钟无人处理"才需要提示；
 * 其余打回（冲突、检查失败）worker 会自行处理，不显示黄 / 橙色。
 */
export function isRejectionAlert(t: Task, now: number): boolean {
  if (t.status !== 'rejected' && t.status !== 'in_progress') return false
  if ((t.rejectionCount ?? 0) >= REJECTED_REPEAT_ALERT) return true
  if (t.status !== 'rejected') return false
  const age = now - Date.parse(t.updatedAt)
  return Number.isFinite(age) && age >= REJECTED_NEGLECT_MS
}

/** 需要用户关注：待回复的讨论、待审查的任务；传入 now 时，停滞的任务与需要提示的打回也算。普通打回不算。 */
export function isAttention(item: Discussion | Task, now?: number): boolean {
  if ('subscribers' in item) return item.status === 'needs-user'
  return item.status === 'review' || (now !== undefined && (isStalled(item, now) || isRejectionAlert(item, now)))
}

export function isTaskDone(t: Task): boolean {
  return t.status === 'merged' || t.status === 'released' || t.status === 'done' || t.status === 'cancelled'
}
