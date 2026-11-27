import { describe, expect, it } from 'vitest'
import { overviewTransitionStep, type OverviewTransitionState } from '../../src/main/overviewTransition'

/** 依次施加事件，返回最终状态与每一步是否要求关闭。 */
const run = (events: Parameters<typeof overviewTransitionStep>[1][], start: OverviewTransitionState = 'idle'): { state: OverviewTransitionState; closes: boolean[] } => {
  let state = start
  const closes: boolean[] = []
  for (const ev of events) {
    const r = overviewTransitionStep(state, ev)
    state = r.state
    closes.push(r.closeOverview)
  }
  return { state, closes }
}

describe('总览过渡窗口的焦点状态机（TK-312）', () => {
  it('总览加载完成后，项目窗口获得焦点即关闭总览，并回到 idle', () => {
    expect(run(['opened', 'loaded', 'project-focus'])).toEqual({ state: 'idle', closes: [false, false, true] })
  })

  it('加载完成前的项目窗口焦点事件不关闭总览（例如从项目窗口按 ⇧⌘O 时）', () => {
    expect(run(['opened', 'project-focus', 'loaded'])).toEqual({ state: 'armed', closes: [false, false, false] })
  })

  it('总览关闭后（手动或自动）回到 idle；之后的项目焦点事件不再关闭', () => {
    expect(run(['opened', 'loaded', 'closed', 'project-focus'])).toEqual({ state: 'idle', closes: [false, false, false, false] })
  })

  it('没有总览时项目窗口焦点不关闭任何东西', () => {
    expect(run(['project-focus'])).toEqual({ state: 'idle', closes: [false] })
  })

  it('总览点击后（已武装）再切换到项目窗口：关闭；重新打开后可再次关闭', () => {
    expect(run(['opened', 'loaded', 'project-focus', 'opened', 'loaded', 'project-focus'])).toEqual({ state: 'idle', closes: [false, false, true, false, false, true] })
  })

  it('已武装时 loaded 再次到达不会退回 loading', () => {
    expect(run(['opened', 'loaded', 'loaded'])).toEqual({ state: 'armed', closes: [false, false, false] })
  })

  it('从 idle 收到 loaded 不会凭空武装', () => {
    expect(run(['loaded', 'project-focus'])).toEqual({ state: 'idle', closes: [false, false] })
  })
})
