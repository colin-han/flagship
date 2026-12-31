import type { BoardTask as Task, TaskStatus } from './types'

/**
 * 任务状态的分类、显示名称和「是否已进入主工作分支」只在这里定义（D-173 模型 3，TK-732）。
 * 别处不要另写状态集合或名称表（守护测试 tests/main/taskStatusGuard.test.ts）。
 */

type Status = Pick<Task, 'status'>

const set = (...s: TaskStatus[]): ReadonlySet<TaskStatus> => new Set(s)

const CLOSED = set('merged', 'released', 'done', 'cancelled')
const FINISHED = set('merged', 'released', 'done')
const LANDED = set('merged', 'released')
const OCCUPYING = set('in_progress', 'rejected')
const IN_HAND = set('in_progress', 'review', 'rejected')
const PENDING = set('todo', 'in_progress', 'review', 'rejected')
const UNSTARTED = set('todo', 'blocked')
const UNSUBMITTED = set('todo', 'in_progress', 'rejected')

/** 已收尾：合并 / 发布 / 完成 / 取消。 */
export const isTaskClosed = (t: Status): boolean => CLOSED.has(t.status)
/** 已完成：收尾且不是取消。 */
export const isTaskFinished = (t: Status): boolean => FINISHED.has(t.status)
/** 改动已经合进目标分支（子任务是父任务分支，是否进了主工作分支看 taskDelivery）。 */
export const isTaskLanded = (t: Status): boolean => LANDED.has(t.status)
/** 占着 worker，不能再派别的任务（待合并的不占）。 */
export const occupiesWorker = (t: Status): boolean => OCCUPYING.has(t.status)
/** 负责人名下还有没做完的工作（含待合并）。 */
export const hasUnfinishedWork = (t: Status): boolean => IN_HAND.has(t.status)
/** 项目里还有要推进的事：待派单，或名下有没做完的（挂起的不算）。 */
export const isTaskPending = (t: Status): boolean => PENDING.has(t.status)
/** 没在进行：待派单或挂起。 */
export const isTaskUnstarted = (t: Status): boolean => UNSTARTED.has(t.status)
/** 还没提交合并、也没挂起：待派单 / 执行中 / 被打回。 */
export const isTaskUnsubmitted = (t: Status): boolean => UNSUBMITTED.has(t.status)

/** 状态名称。`merged` 的任务本身要按发布分支显示，用 taskStatusName；这里的「已合并」只用于讲状态变化。 */
export const TASK_STATUS_NAME: Record<TaskStatus, string> = {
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

export const IN_MAIN_LABEL = '已合入父任务'

type Node = Pick<Task, 'id' | 'status' | 'parentId'>

/** 子任务合进了父任务分支、但没进主工作分支（父任务没合回，取消了的也算）：不算完成。 */
export function unmergedToMain(t: Node, all: readonly Pick<Task, 'id' | 'status'>[]): boolean {
  if (t.parentId === undefined || t.status !== 'merged') return false
  const main = all.find((x) => x.id === t.parentId)
  return main !== undefined && !LANDED.has(main.status) && main.status !== 'done'
}

/** 同上，但父任务已取消的不再等：阶段按它收尾，避免阶段永远完不成。 */
export function pendingInMain(t: Node, all: readonly Node[]): boolean {
  return unmergedToMain(t, all) && all.find((x) => x.id === t.parentId)?.status !== 'cancelled'
}

/** 做完的任务走到了哪一步：只合入了父任务分支 / 待发布 / 已完成；其他状态返回 undefined。 */
export type TaskDelivery = 'inMain' | 'pending' | 'done'

export function taskDelivery(t: Node, all: readonly Pick<Task, 'id' | 'status'>[], hasRelease: boolean): TaskDelivery | undefined {
  if (!FINISHED.has(t.status)) return undefined
  if (unmergedToMain(t, all)) return 'inMain'
  return t.status === 'merged' && hasRelease ? 'pending' : 'done'
}

const DELIVERY_NAME: Record<TaskDelivery, string> = { inMain: IN_MAIN_LABEL, pending: '待发布', done: '已完成' }

/** 任务显示的状态名称（任务列表、详情、搜索、总协调者一致）。 */
export function taskStatusName(t: Node, all: readonly Pick<Task, 'id' | 'status'>[], hasRelease: boolean): string {
  const delivery = taskDelivery(t, all, hasRelease)
  return delivery ? DELIVERY_NAME[delivery] : TASK_STATUS_NAME[t.status]
}

/** 全部任务状态（工具参数的可选值）。 */
export const TASK_STATUSES = Object.keys(TASK_STATUS_NAME) as [TaskStatus, ...TaskStatus[]]
/** 还没收尾的状态。 */
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = TASK_STATUSES.filter((status) => !isTaskClosed({ status }))
