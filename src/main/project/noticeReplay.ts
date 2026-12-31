import type { Task, TaskStatus } from '../../shared/types'
import type { MessageKind } from './delivery'

/**
 * 重启后补送 notice 的判断（TK-735）。
 *
 * - 过时的通知不再补送：「请让出资源」「使用时间到期」这类一次性的通知，重启后服务不会再判断，所以它们改成 reminder，
 *   不落盘、不补送（见 delivery.ts）。
 * - 与任务有关的 notice（互斥资源授予、强制释放、挂起排队、联合挂起）：补送前核对。任务已收尾，或收件会话已不再和
 *   任务有关，就丢弃；不成立的不能送给会话，否则会误导它。
 * - 合并结果（merge-result）：不丢弃（结果照常送达）。只有任务仍需要该会话处理时才唤醒休眠会话：任务被打回（rejected），
 *   或仍未收尾且归该会话；合并成功等已收尾的结果只送达、不唤醒（TK-736）。判断只看任务的当前状态，不看 key 或文字。
 * - 其余仍然成立、需要会话处理的才唤醒休眠会话（互斥资源相关的）；没有启动的项目不唤醒。
 * - 旧的存盘条目没有类别，按原来的方式处理（不核对、不唤醒）。
 */

/** 与某个任务有关的 notice 的 key 前缀：key 形如 `前缀:TK-n:…` */
export const TASK_NOTICE_PREFIXES: readonly string[] = ['mutex-granted', 'mutex-held', 'mutex-forced', 'mutex-suspended', 'joint']

/** 结果类 notice：key 形如 `前缀:TK-n:…`，补送时按任务当前状态决定要不要唤醒（不丢弃） */
const RESULT_NOTICE_PREFIXES: readonly string[] = ['merge-result']

/** 补送时允许唤醒休眠会话的 notice 前缀：需要会话处理的资源相关动作（合并结果另行判断） */
const WAKE_PREFIXES: readonly string[] = TASK_NOTICE_PREFIXES

const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done', 'cancelled'])

export interface ReplayEntry {
  session: string
  key: string
  kind?: MessageKind
}

export type ReplayDecision = { keep: false; reason: string } | { keep: true; wake: boolean }

/** key 的前缀（`前缀:…` 的第一段）。 */
export const keyPrefixOf = (key: string): string => key.split(':')[0] ?? ''

/** 与任务有关的 notice 的任务号（`前缀:TK-n:…` 的第二段）；不是这种形式返回 undefined。 */
export const taskIdOfNoticeKey = (key: string): string | undefined => {
  const id = key.split(':')[1]
  const prefix = keyPrefixOf(key)
  return id !== undefined && /^TK-\d+$/.test(id) && (TASK_NOTICE_PREFIXES.includes(prefix) || RESULT_NOTICE_PREFIXES.includes(prefix)) ? id : undefined
}

/**
 * 判断一条落盘条目重启后怎么处理。task 是 taskIdOfNoticeKey 对应的任务（取不到为 undefined）；
 * activated = 项目是否已启动（没有启动的项目不唤醒）。
 */
export function replayDecision(e: ReplayEntry, task: Pick<Task, 'status' | 'assignee' | 'lastAssignee'> | undefined, activated: boolean): ReplayDecision {
  // 旧条目或其它类别：不核对，唤醒与否照旧（不唤醒）
  if (e.kind !== 'notice') return { keep: true, wake: false }
  const prefix = keyPrefixOf(e.key)
  if (RESULT_NOTICE_PREFIXES.includes(prefix)) {
    // 结果照常送达；只有任务仍需要该会话处理（被打回，或未收尾且归该会话）才唤醒。取不到任务不唤醒
    const needsSession = task !== undefined && !TERMINAL.has(task.status) && (task.status === 'rejected' || task.assignee === e.session)
    return { keep: true, wake: activated && needsSession }
  }
  if (TASK_NOTICE_PREFIXES.includes(prefix)) {
    if (!task) return { keep: false, reason: '任务已不存在' }
    if (TERMINAL.has(task.status)) return { keep: false, reason: `任务已收尾（${task.status}）` }
    if (task.assignee !== e.session && task.lastAssignee !== e.session) return { keep: false, reason: '任务已不再归该会话' }
  }
  return { keep: true, wake: activated && WAKE_PREFIXES.includes(prefix) }
}
