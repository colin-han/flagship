import { describe, expect, it } from 'vitest'
import { CONTEXT_LIMIT_ENV, contextLimitProblem, formatLimit } from '../../src/shared/contextLimit'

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
  })
})
