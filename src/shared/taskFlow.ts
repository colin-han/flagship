import { eventAction, type ActionSource } from './eventAction'

/**
 * 任务流转事件的分类（TK-725）：费用归集（main/cost/attribution.ts）与运行统计（main/runStats/aggregate.ts）共用。
 */
export type TaskFlowStep = { kind: 'claim' } | { kind: 'dispatch' } | { kind: 'reclaim' } | { kind: 'status'; to: string }

/** 任务流转事件的分类；不是任务流转的返回 undefined。 */
export function taskFlowStep(e: ActionSource): TaskFlowStep | undefined {
  if (e.kind !== 'task_updated') return undefined
  const a = eventAction(e)
  switch (a?.type) {
    case 'task_claim':
      return { kind: 'claim' }
    case 'task_dispatch':
      return { kind: 'dispatch' }
    case 'task_reclaim':
      return { kind: 'reclaim' }
    case 'task_status':
      return { kind: 'status', to: a.to }
    default:
      return undefined
  }
}
