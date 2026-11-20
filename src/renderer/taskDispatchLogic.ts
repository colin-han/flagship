import type { Task } from '@shared/types'
import { CLARITIES, COMPLEXITIES, DEFAULT_CLARITY, DEFAULT_COMPLEXITY, minTier, TIER_LABEL, type Clarity, type Complexity } from '@shared/dispatchRules'
import type { TaskDispatchPatch } from '@shared/ipc'
import { isTaskDone } from './attention'

/** 任务详情里“复杂度 / 确定性 / 用户在等”编辑的纯逻辑（D-32）。 */

export interface TaskDispatchForm {
  complexity: Complexity
  clarity: Clarity
  expedite: boolean
}

export const formOfDispatch = (t: Pick<Task, 'complexity' | 'clarity' | 'expedite'>): TaskDispatchForm => ({
  complexity: t.complexity ?? DEFAULT_COMPLEXITY,
  clarity: t.clarity ?? DEFAULT_CLARITY,
  expedite: t.expedite === true
})

/** 只含变化项的补丁；没改动为空对象。 */
export function buildDispatchPatch(t: Pick<Task, 'complexity' | 'clarity' | 'expedite'>, f: TaskDispatchForm): TaskDispatchPatch {
  const base = formOfDispatch(t)
  return {
    ...(f.complexity !== base.complexity ? { complexity: f.complexity } : {}),
    ...(f.clarity !== base.clarity ? { clarity: f.clarity } : {}),
    ...(f.expedite !== base.expedite ? { expedite: f.expedite } : {})
  }
}

/** 已收尾的任务不能再改。 */
export const canEditDispatch = (t: Task): boolean => !isTaskDone(t)

/** 由表单推出的最低档位文字，如“标准档”。 */
export const minTierText = (f: Pick<TaskDispatchForm, 'complexity' | 'clarity'>): string => `${TIER_LABEL[minTier(f)]}档`

/** 表单当前是否走快速通道（P0，或用户在等 + 低复杂度）：给用户一个预期。 */
export function fastLaneText(priority: Task['priority'], f: TaskDispatchForm): string | undefined {
  if (priority === 'P0') return 'P0：走快速通道，可占用预留名额'
  if (f.expedite && f.complexity === 'low') return '用户在等 + 低复杂度：走快速通道，可占用预留名额'
  if (f.expedite) return '“用户在等”只对低复杂度的任务走快速通道；复杂度调到“低”才生效'
  return undefined
}

export { CLARITIES, COMPLEXITIES }
