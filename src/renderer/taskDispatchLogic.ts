import type { Task } from '@shared/types'
import { LEVELS, levelOf, tiersFor, type RunMode, type TaskLevel } from '@shared/dispatchRules'
import type { TaskDispatchPatch } from '@shared/ipc'
import { isTaskDone } from './attention'

/** 任务详情里“难度级别”编辑的纯逻辑（D-40）。 */

export interface TaskDispatchForm {
  level: TaskLevel
}

export const formOfDispatch = (t: Pick<Task, 'level'>): TaskDispatchForm => ({ level: levelOf(t) })

/** 只含变化项的补丁；没改动为空对象。 */
export function buildDispatchPatch(t: Pick<Task, 'level'>, f: TaskDispatchForm): TaskDispatchPatch {
  return f.level !== levelOf(t) ? { level: f.level } : {}
}

/** 已收尾的任务不能再改。 */
export const canEditDispatch = (t: Task): boolean => !isTaskDone(t)

/** 由级别推出的可接档位文字，如“H / M 档”。 */
export const levelTiersText = (f: TaskDispatchForm, mode?: RunMode): string => `${tiersFor(f.level, mode).join(' / ')} 档`

export { LEVELS }
