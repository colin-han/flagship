import type { BoardTask as Task, TaskStatus } from './types'

/**
 * 主任务与子任务（docs/requirements/subtasks.md）的规则：只有一层；子任务合入主任务分支，全部收尾并验收后主任务一次合回主工作分支。
 *
 * 主任务所处的步骤由任务状态推算，不另存：两边不会对不上，app 重启后也不用恢复。
 */

/** 已收尾的状态。 */
const CLOSED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done', 'cancelled'])
/** 算数的收尾（不含取消）。 */
const FINISHED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done'])
/** 已经在主工作分支里的状态。 */
const LANDED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released'])

export type MainStep = 'subtasks' | 'verify' | 'verifying' | 'confirm' | 'landing' | 'merged' | 'cancelled'

export const MAIN_STEP_LABEL: Record<MainStep, string> = {
  subtasks: '子任务进行中',
  verify: '等待验收',
  verifying: '验收中',
  confirm: '等用户确认是否合回',
  landing: '合回主工作分支中',
  merged: '已合回主工作分支',
  cancelled: '已取消'
}

type Node = Pick<Task, 'id' | 'status' | 'parentId'>
type MainNode = Node & Pick<Task, 'main'>

export const isTaskClosed = (t: Pick<Task, 'status'>): boolean => CLOSED.has(t.status)

export const subtasksOf = <T extends Pick<Task, 'parentId'>>(id: string, all: readonly T[]): T[] => all.filter((t) => t.parentId === id)

/** 子任务完成情况：取消的不计入总数。 */
export function subtaskProgress(id: string, all: readonly Node[]): { finished: number; total: number } {
  const own = subtasksOf(id, all).filter((t) => t.status !== 'cancelled')
  return { finished: own.filter((t) => FINISHED.has(t.status)).length, total: own.length }
}

/** 可以验收：子任务全部收尾，且至少有一个真的做完了。 */
export function readyToVerify(id: string, all: readonly Node[]): boolean {
  const { finished, total } = subtaskProgress(id, all)
  return total > 0 && finished === total
}

export function mainStepOf(t: MainNode, all: readonly Node[]): MainStep | undefined {
  if (!t.main) return undefined
  if (t.status === 'cancelled') return 'cancelled'
  if (LANDED.has(t.status) || t.status === 'done') return 'merged'
  if (!readyToVerify(t.id, all)) return 'subtasks'
  if (t.status === 'review') return needsConfirm(t) ? 'confirm' : 'landing'
  return t.status === 'in_progress' || t.status === 'rejected' ? 'verifying' : 'verify'
}

/** 尝试性的主任务还没有得到用户确认：不能合回。 */
export const needsConfirm = (t: Pick<Task, 'main'>): boolean => t.main?.tentative === true && !t.main.confirmed

/** 子任务已合入主任务分支，但主任务还没合回主工作分支：对外不算完成。主任务已取消的不再等。 */
export function pendingInMain(t: Node, all: readonly Node[]): boolean {
  if (t.parentId === undefined || t.status !== 'merged') return false
  const main = all.find((x) => x.id === t.parentId)
  return main !== undefined && !isTaskClosed(main)
}

/** 子任务合进了主任务分支、但没进主工作分支（主任务没合回，取消了的也算）：界面上不能显示成已合并 / 待发布。 */
export function unmergedToMain(t: Node, all: readonly Pick<Task, 'id' | 'status'>[]): boolean {
  if (t.parentId === undefined || t.status !== 'merged') return false
  const main = all.find((x) => x.id === t.parentId)
  return main !== undefined && !LANDED.has(main.status) && main.status !== 'done'
}

export const IN_MAIN_LABEL = '已合入主任务'

/** 尝试性主任务确认表单里的题号与「放弃」的选项下标。 */
export const CONFIRM_QUESTION_ID = 'decision'
export const CONFIRM_ABANDON_PICK = 2

/** 还没开工：没有分支、没有派过。 */
export const isUntouched = (t: Pick<Task, 'status' | 'assignee' | 'lastAssignee'> & { branch?: string }): boolean =>
  (t.status === 'todo' || t.status === 'blocked') && t.assignee === undefined && t.lastAssignee === undefined && t.branch === undefined

/** 能不能往主任务里加子任务；不能则抛错。 */
export function assertAcceptsSubtask(parentId: string, all: readonly MainNode[]): void {
  const p = all.find((t) => t.id === parentId)
  if (!p) throw new Error(`主任务 ${parentId} 不存在`)
  if (p.parentId !== undefined) throw new Error(`${parentId} 是 ${p.parentId} 的子任务，子任务下面不能再有子任务`)
  if (!p.main) throw new Error(`${parentId} 不是主任务：先用 task_update(id="${parentId}", tentative=true/false) 把它标为主任务（true = 尝试性，拿不准就用 true）`)
  if (isTaskClosed(p)) throw new Error(`主任务 ${parentId} 已收尾（${p.status}），不能再加子任务`)
  if (mainStepOf(p, all) === 'landing') throw new Error(`主任务 ${parentId} 正在合回主工作分支，不能再加子任务；被打回后可以加，已合回就另建任务`)
}

export interface MainAction {
  id: string
  to: 'todo' | 'cancelled'
  note: string
}

/** 主任务与子任务之间要跟着变的状态（纯函数，幂等）：取消主任务时取消没收尾的子任务；验收途中加了子任务时主任务退回等待。 */
export function planMainReconcile(all: readonly MainNode[]): MainAction[] {
  const mains = new Map(all.filter((t) => t.main).map((t) => [t.id, t]))
  if (mains.size === 0) return []
  const out: MainAction[] = []
  for (const t of all) {
    if (t.parentId !== undefined && !isTaskClosed(t) && mains.get(t.parentId)?.status === 'cancelled') out.push({ id: t.id, to: 'cancelled', note: `主任务 ${t.parentId} 已取消，一起取消；分支保留` })
    if (t.main && (t.status === 'in_progress' || t.status === 'rejected' || t.status === 'review') && !readyToVerify(t.id, all)) out.push({ id: t.id, to: 'todo', note: '有没完成的子任务，停止验收；子任务全部完成后重新验收' })
  }
  return out
}
