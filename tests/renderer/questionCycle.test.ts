import { describe, expect, it } from 'vitest'
import { buildQuestionOrder, isQuestionCycleKey, nextQuestionRef, type QuestionCycleInput } from '../../src/renderer/questionCycle'

const base = (over: Partial<QuestionCycleInput>): QuestionCycleInput => ({ asks: [], rightOrder: [], isUnread: () => false, current: null, cycle: null, ...over })

describe('⌘D 逐个打开等你回答的话题（TK-648）', () => {
  it('没有等待回答的话题：返回 null（调用方给提示、不跳转）', () => {
    expect(nextQuestionRef(base({ rightOrder: ['D-1'] }))).toBeNull()
  })

  it('没看过的排在前面，其余按右栏顺序', () => {
    const order = buildQuestionOrder(['D-1', 'D-2', 'D-3'], ['D-2', 'D-3', 'D-1'], (id) => id === 'D-3' || id === 'D-1')
    expect(order).toEqual(['D-3', 'D-1', 'D-2'])
  })

  it('没有打开的话题时从第一个开始；之后逐个走，最后一个之后回到第一个', () => {
    const asks = ['D-1', 'D-2']
    const first = nextQuestionRef(base({ asks, rightOrder: asks }))
    expect(first?.ref).toBe('D-1')
    const second = nextQuestionRef(base({ asks, rightOrder: asks, current: 'D-1', cycle: first?.cycle ?? null }))
    expect(second?.ref).toBe('D-2')
    const wrap = nextQuestionRef(base({ asks, rightOrder: asks, current: 'D-2', cycle: second?.cycle ?? null }))
    expect(wrap?.ref).toBe('D-1')
  })

  it('打开即已读不改变顺序：连续按时走遍全部，不在前两个之间来回跳', () => {
    const asks = ['D-1', 'D-2', 'D-3']
    const read = new Set<string>()
    const isUnread = (id: string): boolean => !read.has(id)
    let cycle: string[] | null = null
    let current: string | null = null
    const visited: string[] = []
    for (let i = 0; i < 3; i++) {
      const res = nextQuestionRef(base({ asks, rightOrder: asks, isUnread, current, cycle }))
      if (res === null) throw new Error('应有结果')
      cycle = res.cycle
      current = res.ref
      visited.push(res.ref)
      read.add(res.ref) // 打开即已读
    }
    expect(visited).toEqual(['D-1', 'D-2', 'D-3'])
  })

  it('等待回答的集合变化时重新取顺序；当前话题已不在集合里则从第一个开始', () => {
    const cycle = ['D-1', 'D-2']
    expect(nextQuestionRef(base({ asks: ['D-1', 'D-2', 'D-3'], rightOrder: ['D-1', 'D-2', 'D-3'], current: 'D-1', cycle }))?.ref).toBe('D-2')
    expect(nextQuestionRef(base({ asks: ['D-2'], rightOrder: ['D-2'], current: 'D-1', cycle }))?.ref).toBe('D-2')
  })

  it('只有一个等待回答的话题时，再按是它自己', () => {
    expect(nextQuestionRef(base({ asks: ['D-5'], rightOrder: ['D-5'], current: 'D-5', cycle: ['D-5'] }))?.ref).toBe('D-5')
  })

  it('⌘D 按键识别：只有 ⌘ 加 D（Mac）；带 ⇧ / ⌥ / ⌃ 不算', () => {
    const k = (over: Partial<KeyboardEvent>): Parameters<typeof isQuestionCycleKey>[0] => ({ code: 'KeyD', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, ...over })
    expect(isQuestionCycleKey(k({}), true)).toBe(true)
    expect(isQuestionCycleKey(k({ shiftKey: true }), true)).toBe(false)
    expect(isQuestionCycleKey(k({ altKey: true }), true)).toBe(false)
    expect(isQuestionCycleKey(k({ ctrlKey: true }), true)).toBe(false)
    expect(isQuestionCycleKey(k({ code: 'KeyE' }), true)).toBe(false)
    expect(isQuestionCycleKey(k({ metaKey: false, ctrlKey: true }), false)).toBe(true)
  })
})
