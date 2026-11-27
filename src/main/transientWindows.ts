/**
 * 过渡窗口的焦点状态机（TK-312 总览、TK-318 成本面板，用户 2026-11-26 / 2026-11-27 要求）：
 * 过渡窗口（总览、成本面板）加载完成后，任一项目窗口获得焦点即自动关闭它。每种窗口各持一份状态。
 *
 * - idle：没有该窗口（或已关闭）。
 * - loading：窗口刚创建、还没加载完成。此期间的项目窗口焦点事件（例如从项目窗口打开它时，项目窗口先收到的焦点）不关闭窗口。
 * - armed：窗口已加载完成；之后任一项目窗口获得焦点，关闭窗口（close: true）并回到 idle。
 *
 * 纯函数，不依赖 Electron；主进程在对应事件上调用 {@link transientTransitionStep} 并按结果关闭窗口。
 */
export type TransientState = 'idle' | 'loading' | 'armed'

export type TransientEvent =
  /** 窗口被创建 */
  | 'opened'
  /** 窗口页面加载完成 */
  | 'loaded'
  /** 某个项目窗口获得焦点 */
  | 'project-focus'
  /** 窗口已关闭（手动或自动） */
  | 'closed'

export interface TransientResult {
  state: TransientState
  /** 本次事件要求关闭该窗口（程序关闭，不触发 Cmd+Q 确认） */
  close: boolean
}

export function transientTransitionStep(state: TransientState, event: TransientEvent): TransientResult {
  switch (event) {
    case 'opened':
      return { state: 'loading', close: false }
    case 'loaded':
      return { state: state === 'loading' ? 'armed' : state, close: false }
    case 'project-focus':
      return state === 'armed' ? { state: 'idle', close: true } : { state, close: false }
    case 'closed':
      return { state: 'idle', close: false }
  }
}

/** 过渡窗口的种类（与 AuxWindowSpec.kind 一致）。 */
export type TransientKind = 'overview' | 'cost'
export const TRANSIENT_KINDS: readonly TransientKind[] = ['overview', 'cost']

/** 各过渡窗口的状态（每种一份）。 */
export type TransientStates = Record<TransientKind, TransientState>
export const initialTransientStates = (): TransientStates => ({ overview: 'idle', cost: 'idle' })

/** 推进某一种过渡窗口的状态，返回新的整体状态与是否要求关闭该窗口；其他种类的状态不受影响。 */
export function stepTransient(states: TransientStates, kind: TransientKind, event: TransientEvent): { states: TransientStates; close: boolean } {
  const r = transientTransitionStep(states[kind], event)
  return { states: { ...states, [kind]: r.state }, close: r.close }
}

/** 某个项目窗口获得焦点：返回新的整体状态与要关闭的窗口种类（已加载完成的那些）。 */
export function onProjectFocus(states: TransientStates): { states: TransientStates; close: TransientKind[] } {
  let next = states
  const close: TransientKind[] = []
  for (const kind of TRANSIENT_KINDS) {
    const r = stepTransient(next, kind, 'project-focus')
    next = r.states
    if (r.close) close.push(kind)
  }
  return { states: next, close }
}
