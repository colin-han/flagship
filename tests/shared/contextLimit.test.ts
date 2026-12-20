import { describe, expect, it } from 'vitest'
import { CONTEXT_LIMIT_ENV, contextLimitProblem, effectiveContextLimit, DEFAULT_SLOT_CONTEXT_LIMIT, formatLimit, slotContextLimitOf } from '../../src/shared/contextLimit'

describe('contextLimitProblem（TK-95）', () => {
  it('合法：100k 到模型窗口之间的正整数', () => {
    expect(contextLimitProblem(400_000, 1_000_000)).toBeUndefined()
    expect(contextLimitProblem(100_000, 200_000)).toBeUndefined()
    expect(contextLimitProblem(200_000, 200_000)).toBeUndefined()
  })
  it('非法：非整数 / 非正 / 低于 100k / 超过模型窗口（上限最多 1M）', () => {
    expect(contextLimitProblem(1.5, 1_000_000)).toContain('正整数')
    expect(contextLimitProblem(0, 1_000_000)).toContain('正整数')
    expect(contextLimitProblem(99_999, 1_000_000)).toContain('不能低于 100k')
    expect(contextLimitProblem(300_000, 200_000)).toContain('模型窗口（200k）')
    expect(contextLimitProblem(2_000_000, 5_000_000)).toContain('模型窗口（1000k）')
  })
  it('常量与紧凑写法', () => {
    expect(CONTEXT_LIMIT_ENV).toBe('CLAUDE_CODE_AUTO_COMPACT_WINDOW')
    expect(formatLimit(400_000)).toBe('400k')
    expect(formatLimit(1_000_000)).toBe('1M')
    expect(DEFAULT_SLOT_CONTEXT_LIMIT).toBe(400_000)
    expect(slotContextLimitOf(undefined)).toBe(400_000) // 省略 = 缺省 400k
    expect(slotContextLimitOf({ contextLimit: 0 })).toBe(0)
    expect(slotContextLimitOf({ contextLimit: 600_000 })).toBe(600_000)
  })
})

describe('effectiveContextLimit（TK-59：会话 > 槽位 > 不限，再与模型窗口取小）', () => {
  it('绑定槽位的会话：没设会话上限时用槽位（省略 = 缺省 400k，0 = 不限），来源 slot', () => {
    expect(effectiveContextLimit({ slotBound: true, slotLimit: 400_000, modelWindow: 1_000_000 })).toEqual({ limit: 400_000, source: 'slot' })
    expect(effectiveContextLimit({ slotBound: true, slotLimit: 600_000, modelWindow: 1_000_000 })).toEqual({ limit: 600_000, source: 'slot' })
    expect(effectiveContextLimit({ slotBound: true, slotLimit: 0, modelWindow: 1_000_000 })).toEqual({ limit: undefined, source: 'slot' })
  })

  it('会话自己设了 contextLimit：以会话的为准（槽位的值不生效），来源 session', () => {
    expect(effectiveContextLimit({ slotBound: true, sessionLimit: 200_000, slotLimit: 400_000, modelWindow: 1_000_000 })).toEqual({ limit: 200_000, source: 'session' })
    expect(effectiveContextLimit({ slotBound: true, sessionLimit: 300_000, slotLimit: 0, modelWindow: 1_000_000 })).toEqual({ limit: 300_000, source: 'session' })
  })

  it('写死模型的会话：没设 = 不限；设了用会话的', () => {
    expect(effectiveContextLimit({ slotBound: false, modelWindow: 1_000_000 })).toEqual({ limit: undefined, source: 'none' })
    expect(effectiveContextLimit({ slotBound: false, sessionLimit: 400_000, modelWindow: 1_000_000 })).toEqual({ limit: 400_000, source: 'session' })
    expect(effectiveContextLimit({ slotBound: false, sessionLimit: 400_000, slotLimit: 400_000, modelWindow: 1_000_000 })).toEqual({ limit: 400_000, source: 'session' }) // slotLimit 传了也不该用（防御）
  })

  it('槽位解析失败 / 回退（没有 slotLimit）：绑定槽位但按不限处理', () => {
    expect(effectiveContextLimit({ slotBound: true, modelWindow: 200_000 })).toEqual({ limit: undefined, source: 'none' })
  })

  it('与模型窗口取小：被截断时带 beforeWindow（截断前的值）', () => {
    expect(effectiveContextLimit({ slotBound: true, slotLimit: 400_000, modelWindow: 200_000 })).toEqual({ limit: 200_000, source: 'slot', beforeWindow: 400_000 })
    expect(effectiveContextLimit({ slotBound: false, sessionLimit: 500_000, modelWindow: 400_000 })).toEqual({ limit: 400_000, source: 'session', beforeWindow: 500_000 })
    expect(effectiveContextLimit({ slotBound: true, slotLimit: 0, modelWindow: 200_000 })).toEqual({ limit: undefined, source: 'slot' }) // 不限不被窗口截
  })

  it('会话的非法值（0 / 负数 / 非整数）不生效：回到槽位', () => {
    expect(effectiveContextLimit({ slotBound: true, sessionLimit: 0, slotLimit: 400_000, modelWindow: 1_000_000 }).source).toBe('slot')
    expect(effectiveContextLimit({ slotBound: true, sessionLimit: -5, slotLimit: 400_000, modelWindow: 1_000_000 }).source).toBe('slot')
    expect(effectiveContextLimit({ slotBound: true, sessionLimit: 1.5, slotLimit: 400_000, modelWindow: 1_000_000 }).source).toBe('slot')
  })
})
