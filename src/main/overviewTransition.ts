/**
 * 总览过渡窗口的焦点状态机（TK-312，用户 2026-11-26 要求）：总览打开后，切换到任一项目窗口即自动关闭总览。
 *
 * - idle：没有总览窗口（或已关闭）。
 * - loading：总览刚创建、还没加载完成。此期间的项目窗口焦点事件（例如从项目窗口按 ⇧⌘O 时，项目窗口先收到的焦点）不关闭总览。
 * - armed：总览已加载完成；之后任一项目窗口获得焦点，关闭总览（closeOverview: true）并回到 idle。
 *
 * 纯函数，不依赖 Electron；主进程在对应事件上调用 {@link overviewTransitionStep} 并按结果关闭窗口。
 */
export type OverviewTransitionState = 'idle' | 'loading' | 'armed'

export type OverviewTransitionEvent =
  /** 总览窗口被创建 */
  | 'opened'
  /** 总览窗口页面加载完成 */
  | 'loaded'
  /** 某个项目窗口获得焦点 */
  | 'project-focus'
  /** 总览窗口已关闭（手动或自动） */
  | 'closed'

export interface OverviewTransitionResult {
  state: OverviewTransitionState
  /** 本次事件要求关闭总览窗口（程序关闭，不触发 Cmd+Q 确认） */
  closeOverview: boolean
}

export function overviewTransitionStep(state: OverviewTransitionState, event: OverviewTransitionEvent): OverviewTransitionResult {
  switch (event) {
    case 'opened':
      return { state: 'loading', closeOverview: false }
    case 'loaded':
      return { state: state === 'loading' ? 'armed' : state, closeOverview: false }
    case 'project-focus':
      return state === 'armed' ? { state: 'idle', closeOverview: true } : { state, closeOverview: false }
    case 'closed':
      return { state: 'idle', closeOverview: false }
  }
}
