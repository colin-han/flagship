import { transientTransitionStep, type TransientEvent, type TransientState } from './transientWindows'

/**
 * 总览过渡窗口的焦点状态机（TK-312）：通用实现见 {@link transientTransitionStep}（transientWindows.ts，TK-318 起成本面板共用），
 * 这里保留总览专用的名字与结果字段（closeOverview）。
 */
export type OverviewTransitionState = TransientState
export type OverviewTransitionEvent = TransientEvent

export interface OverviewTransitionResult {
  state: OverviewTransitionState
  /** 本次事件要求关闭总览窗口（程序关闭，不触发 Cmd+Q 确认） */
  closeOverview: boolean
}

export function overviewTransitionStep(state: OverviewTransitionState, event: OverviewTransitionEvent): OverviewTransitionResult {
  const r = transientTransitionStep(state, event)
  return { state: r.state, closeOverview: r.close }
}
