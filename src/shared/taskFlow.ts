import type { FlagshipEvent } from './types'

/**
 * 任务流转事件的文字规则（TK-725）：费用归集（main/cost/attribution.ts）与运行统计（main/runStats/aggregate.ts）共用，
 * 不各写一套文字匹配。写这些事件的地方是 main/store/boardStore.ts（claimTask / dispatchTask / revokeDispatch / updateTask）；
 * 改了那里的文字，这里要一起改，测试（tests/main/cost/taskFlow.test.ts）用真实写入函数产生的事件验证。
 */

/** worker 确认接受派单（task_claim）：开始执行。 */
export const CLAIM_CONFIRMED = /^确认接受派单 (TK-\d+)/
/** 旧格式（TK-n 之前）：认领任务即开工；保留以便认得历史记录。 */
export const CLAIM_LEGACY = /^认领任务/
/** app 派单（未确认）：任务进入 in_progress，负责人是 worker，但 worker 还没开始。 */
export const DISPATCH = /^派单 (TK-\d+) →/
/** 收回未确认的派单：任务回到 todo，原负责人的窗口结束。 */
export const RECLAIM = /^收回派单 (TK-\d+)/
/** 状态迁移：`状态 从 → 到`（后面可以跟其它说明）。 */
export const STATUS = /状态 (\S+) → ([a-z_]+)/

export type TaskFlowStep = { kind: 'claim' } | { kind: 'dispatch' } | { kind: 'reclaim' } | { kind: 'status'; to: string }

/** 任务流转事件的分类；不是任务流转的返回 undefined。 */
export function taskFlowStep(e: Pick<FlagshipEvent, 'kind' | 'text'>): TaskFlowStep | undefined {
  if (e.kind !== 'task_updated') return undefined
  if (CLAIM_CONFIRMED.test(e.text) || CLAIM_LEGACY.test(e.text)) return { kind: 'claim' }
  if (DISPATCH.test(e.text)) return { kind: 'dispatch' }
  if (RECLAIM.test(e.text)) return { kind: 'reclaim' }
  const m = STATUS.exec(e.text)
  return m ? { kind: 'status', to: m[2] } : undefined
}
