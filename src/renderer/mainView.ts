import type { Task, TaskStatus } from '@shared/types'
import { IN_MAIN_LABEL, isTaskClosed, mainStepOf, subtaskProgress, subtasksOf, unmergedToMain, type MainStep } from '@flagship/board-core'
import { taskStage } from '@shared/release'
import { stageLabel, displayStatus } from './taskDisplay'
import { WAITING_LABEL, type TaskWait } from '@shared/taskWait'
import { mainStatusOf, rowWait, taskNumber, type MainStatus } from './taskRowLogic'

/** 父任务与子任务在界面上的层级与状态文字（docs/requirements/subtasks.md §3）。步骤推算直接用 board-core 的函数。 */

/** 分组只看顶层任务：子任务显示在它的父任务下面；父任务不在列表里的按普通任务显示。 */
export function topTasks(tasks: readonly Task[]): Task[] {
  const ids = new Set(tasks.map((t) => t.id))
  return tasks.filter((t) => t.parentId === undefined || !ids.has(t.parentId))
}

/** 某个父任务的子任务，按编号从小到大。 */
export const childrenOf = (id: string, tasks: readonly Task[]): Task[] => subtasksOf(id, tasks).sort((a, b) => taskNumber(a.id) - taskNumber(b.id))

/** 任务状态文字：没进主工作分支的子任务显示「已合入父任务」；还有条件没满足的显示「等待中」。 */
export function taskStatusText(t: Task, tasks: readonly Task[], hasRelease: boolean, wait: TaskWait | undefined): string {
  return unmergedToMain(t, tasks) ? IN_MAIN_LABEL : rowWait(t, wait) ? WAITING_LABEL : stageLabel(displayStatus(t), hasRelease)
}

/** 待发布组头的数量：合回之后的子任务照常计入，没合回的不算。 */
export const pendingCount = (tasks: readonly Task[], hasRelease: boolean): number => tasks.filter((t) => taskStage(t, hasRelease) === 'pending' && !unmergedToMain(t, tasks)).length

const STEP_STATUS: Partial<Record<MainStep, Pick<MainStatus, 'label' | 'tone' | 'kind'>>> = {
  subtasks: { kind: 'running', label: '进行中', tone: 'warn' },
  verify: { kind: 'todo', label: '待验收', tone: 'neutral' },
  verifying: { kind: 'running', label: '验收中', tone: 'warn' },
  confirm: { kind: 'confirm', label: '等你确认', tone: 'alert' },
  landing: { kind: 'review', label: '合回中', tone: 'accent' }
}

/** 父任务那一行的状态（步骤 · 完成数）；已合回 / 取消 / 等待中 / 打回时返回 undefined，按普通任务显示。 */
export function mainRowStatus(t: Task, tasks: readonly Task[], wait?: TaskWait): MainStatus | undefined {
  if (t.status === 'blocked' || t.status === 'rejected' || rowWait(t, wait)) return undefined
  const step = mainStepOf(t, tasks)
  const base = step === undefined ? undefined : STEP_STATUS[step]
  if (!base) return undefined
  const { finished, total } = subtaskProgress(t.id, tasks)
  if (total === 0) return { kind: 'todo', label: '待拆子任务', tone: 'neutral' }
  return { ...base, label: `${base.label} · ${finished}/${total}` }
}

/** 任务行的状态：父任务等待中 / 打回时用普通任务的文字，后面仍带子任务完成数。 */
export function rowStatusOf(t: Task, shown: TaskStatus, now: number, hasRelease: boolean, all: readonly Task[], wait?: TaskWait): MainStatus {
  const step = mainRowStatus(t, all, wait)
  if (step) return step
  const status = mainStatusOf(t, shown, now, hasRelease, all, wait)
  const { finished, total } = subtaskProgress(t.id, all)
  return t.main && total > 0 && !isTaskClosed(t) ? { ...status, label: `${status.label} · ${finished}/${total}` } : status
}

/** 父任务那一组默认展开；收尾了的默认收起。fold 为用户操作过的记录（true = 收起）。 */
export function mainExpanded(t: Pick<Task, 'id' | 'status'>, folds: Readonly<Record<string, boolean>>): boolean {
  const fold = folds[t.id]
  return fold === undefined ? !['merged', 'released', 'done', 'cancelled'].includes(t.status) : !fold
}
