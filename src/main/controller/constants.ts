import type { EventKind, SessionRuntime } from '../../shared/types'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/** 用户在界面修改 memory 后注入给该会话的通知。 */
export const MEMORY_UPDATED_MESSAGE = `${FLAGSHIP_EVENT} 用户更新了你的 memory，请 memory_get 重新读取并以新内容为准。`
export const RELEASE_CHECK_MS = 30_000
export const UNDELIVERED_CHECK_MS = 15_000
export const REVIEW_CHECK_MS = 60_000
/** session_wake 等待唤醒完成的上限 */
export const WAKE_WAIT_MS = 90_000
/** 每天时段结束后，负责人仍未释放任务多久就告警 */
export const SCHEDULE_GRACE_MS = 10 * 60_000
export const STALE_CHECK_MS = 15_000
/** 计划任务到期检查间隔：每次只读 schedulers 目录里的几个小文件，不开高频轮询 */
export const SCHEDULER_CHECK_MS = 30_000
/** 终端按需挂载的定时对账间隔（到期断开）；只读内存 */
export const ATTACH_CHECK_MS = 30_000
/** 等待终端挂载后再写出的文本（登录 /login 等）的有效期 */
export const PENDING_WRITE_TTL_MS = 60_000
export const CONTEXT_CHECK_MS = 15_000


/** Git 快照里各 worktree 状态的缓存时长：合并连续触发的刷新（TK-81） */
export const GIT_CACHE_MS = 8000
/** 子进程创建次数的日志间隔 */
export const EXEC_LOG_MS = 5 * 60_000
/** 巡检进程扫描（ps）的最小间隔 */
export const PROC_SCAN_MIN_MS = 50_000


export const USER = 'user'
export const MAX_APP_ERRORS = 50
export const APP_EVENT_ACTOR = 'flagship'
export const ALIVE: ReadonlySet<SessionRuntime['status']> = new Set(['busy', 'idle', 'waiting'])
/** 影响要不要阻止系统休眠的事件：任务创建 / 状态变化 / 合并流转、全量测试开始和结束。 */
export const SLEEP_GUARD_KINDS: ReadonlySet<EventKind> = new Set(['task_created', 'task_updated', 'merge_requested', 'merge_result', 'full_test'])
export const SLEEP_GUARD_CHECK_MS = 60_000
export const BOARD_KINDS: ReadonlySet<EventKind> = new Set([
  'discussion_created',
  'discussion_replied',
  'discussion_status',
  'task_created',
  'task_updated',
  'merge_requested',
  'merge_result',
  'scheduler_created',
  'scheduler_updated',
  'phase_updated',
  'scheduler_run',
  'monitor_created',
  'monitor_updated',
  'monitor_run',
  'task_commented'
])

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
