import type { DiscussionStatus, TaskStatus } from '@shared/types'
import { FILE_REF_PREFIX } from '@shared/fileRefs'
import { REVIEW_STATUS_LABEL } from '@flagship/board-core'

export const DISCUSSION_STATUS_LABEL: Record<DiscussionStatus, string> = {
  'needs-user': '等待回答',
  answered: '已回答',
  discussing: '讨论中',
  settled: '已定论',
  closed: '已关闭'
}

/** 讨论状态的说法：审查讨论（D-122）用自己的一套（等你审查 / 修改中 / 已合入 / 已放弃）。 */
export const discussionStatusLabel = (d: { status: DiscussionStatus; review?: boolean }): string => (d.review ? REVIEW_STATUS_LABEL : DISCUSSION_STATUS_LABEL)[d.status]

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  todo: '待派单',
  in_progress: '执行中',
  review: '待合并',
  rejected: '已打回',
  blocked: '等待中',
  merged: '已合并',
  released: '已完成',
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

const DISCUSSION_RE = /^D-\d+$/
/** 详情抽屉里 Monitor 的引用形式：`monitor:<名字>`；新增表单为 `new-monitor`。 */
export const MONITOR_REF_PREFIX = 'monitor:'
export const monitorRef = (name: string): string => `${MONITOR_REF_PREFIX}${name}`
export const NEW_MONITOR_REF = 'new-monitor'

const SCHEDULER_RE = /^S-\d+$/
const TASK_RE = /^TK-\d+$/

/** 事件的 ref → 详情抽屉引用：讨论/任务编号原样，会话名映射为 `session:<名>`；其余（如 `sessions`）返回 null，显示为纯文本。 */
export function eventRefTarget(ref: string, sessionNames: readonly string[], monitorNames: readonly string[] = []): string | null {
  if (DISCUSSION_RE.test(ref) || TASK_RE.test(ref) || SCHEDULER_RE.test(ref)) return ref
  if (monitorNames.includes(ref)) return monitorRef(ref)
  if (sessionNames.includes(ref)) return workerRef(ref)
  return null
}

/** 详情抽屉里 Roadmap 面板的引用（TK-183）。 */
export const ROADMAP_REF = 'roadmap'

/** 阶段引用（P-n）：在详情抽屉里打开 Roadmap 面板并选中该阶段（TK-258）。 */
export const PHASE_REF_RE = /^P-\d+$/
/** 是 Roadmap 面板的引用（roadmap 或具体阶段 P-n）。 */
export const isRoadmapRef = (ref: string | null | undefined): boolean => ref === ROADMAP_REF || (ref != null && PHASE_REF_RE.test(ref))

/** 帮助面板的引用（TK-458）：`help` 或 `help:<锚点>`（锚点见 glossary.ts / helpContent.ts，定位到面板里对应的条目）。 */
export const HELP_REF = 'help'
export const HELP_REF_PREFIX = 'help:'
export const helpRef = (anchor?: string): string => (anchor ? `${HELP_REF_PREFIX}${anchor}` : HELP_REF)
export const isHelpRef = (ref: string | null | undefined): boolean => ref === HELP_REF || (ref != null && ref.startsWith(HELP_REF_PREFIX))
/** 帮助引用 → 锚点（没有锚点返回 undefined）。 */
export const helpAnchorOf = (ref: string): string | undefined => (ref.startsWith(HELP_REF_PREFIX) ? ref.slice(HELP_REF_PREFIX.length) || undefined : undefined)

export type DetailKind = 'discussion' | 'task' | 'scheduler' | 'monitor' | 'session' | 'git' | 'roadmap' | 'help' | 'file' | 'unknown'

export function detailKindOf(ref: string): DetailKind {
  if (ref.startsWith(WORKER_REF_PREFIX)) return 'session'
  if (ref.startsWith('git:')) return 'git'
  if (ref.startsWith(FILE_REF_PREFIX)) return 'file'
  if (isRoadmapRef(ref)) return 'roadmap'
  if (isHelpRef(ref)) return 'help'
  if (ref.startsWith(MONITOR_REF_PREFIX) || ref === NEW_MONITOR_REF) return 'monitor'
  if (TASK_RE.test(ref)) return 'task'
  if (DISCUSSION_RE.test(ref)) return 'discussion'
  if (SCHEDULER_RE.test(ref)) return 'scheduler'
  return 'unknown'
}
