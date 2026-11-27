import { describe, expect, it } from 'vitest'
import { initialTransientStates, onProjectFocus, stepTransient, transientTransitionStep, type TransientEvent, type TransientKind, type TransientStates } from '../../src/main/transientWindows'

/** 依次施加（种类, 事件）：事件 'project-focus' 走 onProjectFocus（所有种类一起判断）；返回最终状态与每一步关闭的窗口种类。 */
const run = (steps: Array<[TransientKind, TransientEvent] | 'project-focus'>): { states: TransientStates; closes: TransientKind[][] } => {
  let states = initialTransientStates()
  const closes: TransientKind[][] = []
  for (const s of steps) {
    if (s === 'project-focus') {
      const r = onProjectFocus(states)
      states = r.states
      closes.push(r.close)
    } else {
      const r = stepTransient(states, s[0], s[1])
      states = r.states
      closes.push(r.close ? [s[0]] : [])
    }
  }
  return { states, closes }
}

describe('通用过渡窗口状态机（TK-318）', () => {
  it('与总览同一套规则：加载完成后项目窗口获得焦点才关闭', () => {
    expect(transientTransitionStep('loading', 'project-focus')).toEqual({ state: 'loading', close: false })
    expect(transientTransitionStep('armed', 'project-focus')).toEqual({ state: 'idle', close: true })
    expect(transientTransitionStep('idle', 'loaded')).toEqual({ state: 'idle', close: false })
  })
})

describe('成本面板实例（TK-318）', () => {
  it('成本面板加载完成后，项目窗口获得焦点即关闭成本面板', () => {
    const r = run([['cost', 'opened'], ['cost', 'loaded'], 'project-focus'])
    expect(r.closes).toEqual([[], [], ['cost']])
    expect(r.states).toEqual({ overview: 'idle', cost: 'idle' })
  })

  it('加载完成前的项目窗口焦点（从项目窗口打开成本面板时）不关闭，加载完成后仍武装', () => {
    const r = run([['cost', 'opened'], 'project-focus', ['cost', 'loaded']])
    expect(r.closes).toEqual([[], [], []])
    expect(r.states.cost).toBe('armed')
  })

  it('没有成本面板时项目窗口焦点什么都不关', () => {
    expect(run(['project-focus']).closes).toEqual([[]])
  })

  it('成本面板关闭后（手动或自动）回到 idle，重新打开可再次过渡关闭', () => {
    const r = run([['cost', 'opened'], ['cost', 'loaded'], ['cost', 'closed'], 'project-focus', ['cost', 'opened'], ['cost', 'loaded'], 'project-focus'])
    expect(r.closes).toEqual([[], [], [], [], [], [], ['cost']])
  })

  it('总览与成本面板各一份状态：只有已加载完成的那个被关闭', () => {
    const r = run([['overview', 'opened'], ['overview', 'loaded'], ['cost', 'opened'], 'project-focus'])
    expect(r.closes[3]).toEqual(['overview'])
    expect(r.states).toEqual({ overview: 'idle', cost: 'loading' })
  })

  it('两个都已加载完成时一次项目焦点同时关闭两者', () => {
    const r = run([['overview', 'opened'], ['overview', 'loaded'], ['cost', 'opened'], ['cost', 'loaded'], 'project-focus'])
    expect(r.closes[4]).toEqual(['overview', 'cost'])
    expect(r.states).toEqual({ overview: 'idle', cost: 'idle' })
  })

  it('关闭其中一个不影响另一个的状态', () => {
    const r = run([['overview', 'opened'], ['overview', 'loaded'], ['cost', 'opened'], ['cost', 'loaded'], ['cost', 'closed']])
    expect(r.states).toEqual({ overview: 'armed', cost: 'idle' })
  })
})
