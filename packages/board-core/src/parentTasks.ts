import { hasUnfinishedWork, isTaskClosed, isTaskFinished, isTaskUnstarted, occupiesWorker } from './taskStatus'
import type { BoardTask as Task } from './types'

/**
 * 父任务与子任务（docs/requirements/subtasks.md）的规则：只有一层；子任务合入父任务分支，全部收尾并验收后父任务一次合回主工作分支。
 *
 * 父任务所处的步骤由任务状态推算，不另存：两边不会对不上，app 重启后也不用恢复。
 */

export type ParentStep = 'subtasks' | 'verify' | 'verifying' | 'confirm' | 'landing' | 'merged' | 'cancelled'

export const PARENT_STEP_LABEL: Record<ParentStep, string> = {
  subtasks: '子任务进行中',
  verify: '等待验收',
  verifying: '验收中',
  confirm: '等用户确认是否合回',
  landing: '合回主工作分支中',
  merged: '已合回主工作分支',
  cancelled: '已取消'
}

type Node = Pick<Task, 'id' | 'status' | 'parentId'>
type ParentNode = Node & Pick<Task, 'main'>

export const subtasksOf = <T extends Pick<Task, 'parentId'>>(id: string, all: readonly T[]): T[] => all.filter((t) => t.parentId === id)

/** 子任务完成情况：取消的不计入总数。 */
export function subtaskProgress(id: string, all: readonly Node[]): { finished: number; total: number } {
  const own = subtasksOf(id, all).filter((t) => t.status !== 'cancelled')
  return { finished: own.filter(isTaskFinished).length, total: own.length }
}

/** 可以验收：子任务全部收尾，且至少有一个真的做完了。 */
export function readyToVerify(id: string, all: readonly Node[]): boolean {
  const { finished, total } = subtaskProgress(id, all)
  return total > 0 && finished === total
}

export function parentStepOf(t: ParentNode, all: readonly Node[]): ParentStep | undefined {
  if (!t.main) return undefined
  if (t.status === 'cancelled') return 'cancelled'
  if (isTaskFinished(t)) return 'merged'
  if (!readyToVerify(t.id, all)) return 'subtasks'
  if (t.status === 'review') return needsConfirm(t) ? 'confirm' : 'landing'
  return occupiesWorker(t) ? 'verifying' : 'verify'
}

/** 尝试性的父任务还没有得到用户确认：不能合回。 */
export const needsConfirm = (t: Pick<Task, 'main'>): boolean => t.main?.tentative === true && !t.main.confirmed

/** 尝试性父任务确认表单里的题号与「放弃」的选项下标。 */
export const CONFIRM_QUESTION_ID = 'decision'
export const CONFIRM_ABANDON_PICK = 2

/** 还没开工：没有分支、没有派过。 */
export const isUntouched = (t: Pick<Task, 'status' | 'assignee' | 'lastAssignee'> & { branch?: string }): boolean =>
  isTaskUnstarted(t) && t.assignee === undefined && t.lastAssignee === undefined && t.branch === undefined

/** 能不能往父任务里加子任务；不能则抛错。 */
export function assertAcceptsSubtask(parentId: string, all: readonly ParentNode[]): void {
  const p = all.find((t) => t.id === parentId)
  if (!p) throw new Error(`父任务 ${parentId} 不存在`)
  if (p.parentId !== undefined) throw new Error(`${parentId} 是 ${p.parentId} 的子任务，子任务下面不能再有子任务`)
  if (!p.main) throw new Error(`${parentId} 不是父任务：先用 task_update(id="${parentId}", tentative=true/false) 把它标为父任务（true = 尝试性，拿不准就用 true）`)
  if (isTaskClosed(p)) throw new Error(`父任务 ${parentId} 已收尾（${p.status}），不能再加子任务`)
  if (parentStepOf(p, all) === 'landing') throw new Error(`父任务 ${parentId} 正在合回主工作分支，不能再加子任务；被打回后可以加，已合回就另建任务`)
}

export interface ParentAction {
  id: string
  to: 'todo' | 'cancelled'
  note: string
}

/** 父任务与子任务之间要跟着变的状态（纯函数，幂等）：取消父任务时取消没收尾的子任务；验收途中加了子任务时父任务退回等待。 */
export function planParentReconcile(all: readonly ParentNode[]): ParentAction[] {
  const parents = new Map(all.filter((t) => t.main).map((t) => [t.id, t]))
  if (parents.size === 0) return []
  const out: ParentAction[] = []
  for (const t of all) {
    if (t.parentId !== undefined && !isTaskClosed(t) && parents.get(t.parentId)?.status === 'cancelled') out.push({ id: t.id, to: 'cancelled', note: `父任务 ${t.parentId} 已取消，一起取消；分支保留` })
    if (t.main && hasUnfinishedWork(t) && !readyToVerify(t.id, all)) out.push({ id: t.id, to: 'todo', note: '有没完成的子任务，停止验收；子任务全部完成后重新验收' })
  }
  return out
}
