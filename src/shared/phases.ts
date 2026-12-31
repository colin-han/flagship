import { phaseSummaryText, type PhaseSummaryStats } from '@flagship/board-core'
import type { Phase } from './types'
import { FLAGSHIP_EVENT } from './messagePrefix'

// 阶段的通用规则与统计在看板核心包（D-108 M0）；这里只留交给 architect 的事件文本（Flagship 的会话编排）。

/**
 * 开启 autoAdvance 的阶段任务全部结束时，交给 architect 核对退出标准的事件文本（TK-233）。
 * 不建讨论；architect 核对后达标就切换，否则按原方式 question_to_user。
 */
export function autoAdvanceMessage(phase: Pick<Phase, 'id' | 'title'>, next: Pick<Phase, 'id' | 'title'> | undefined, stats: PhaseSummaryStats): string {
  return [
    `${FLAGSHIP_EVENT} ${phase.id} 任务已全部结束（已开启自动进入下一阶段），请核对退出标准。`,
    `阶段：${phase.id} ${phase.title}；${next ? `下一阶段：${next.id} ${next.title}` : '没有后续的计划中阶段（达标只需把本阶段标为 done 并通知用户）'}。`,
    '',
    phaseSummaryText(stats),
    '',
    '按 architect 提示词「阶段自动进入」流程：逐条核对 phase_get 里的退出标准并给出证据；全部达成才 phase_update(done, summary) → 同步 roadmap → 挪遗留任务 → 把下一阶段设为 active → message_to_user 附核对表；有任何一条没达成 / 无法验证 / 需要观察，不切换，改用 question_to_user 询问用户。'
  ].join('\n')
}
