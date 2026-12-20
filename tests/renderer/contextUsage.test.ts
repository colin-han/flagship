import { describe, expect, it } from 'vitest'
import { contextLevel, contextPercent, contextView, formatTokens } from '../../src/renderer/contextUsage'

describe('formatTokens', () => {
  it('紧凑写法', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(823)).toBe('823')
    expect(formatTokens(1000)).toBe('1k')
    expect(formatTokens(62_345)).toBe('62k')
    expect(formatTokens(999_499)).toBe('999k')
    expect(formatTokens(1_000_000)).toBe('1M')
    expect(formatTokens(1_234_567)).toBe('1.2M')
  })
})

describe('contextLevel：超过 70% 橙、超过 90% 红（严格大于）', () => {
  it('边界值', () => {
    expect(contextLevel(0)).toBe('ok')
    expect(contextLevel(70)).toBe('ok')
    expect(contextLevel(70.1)).toBe('warn')
    expect(contextLevel(90)).toBe('warn')
    expect(contextLevel(90.1)).toBe('danger')
    expect(contextLevel(120)).toBe('danger')
  })

  it('百分比：占用 / 上限', () => {
    expect(contextPercent(62_000, 200_000)).toBeCloseTo(31)
    expect(contextPercent(150_000, 200_000)).toBeCloseTo(75)
  })
})

describe('contextView 会话上限（TK-95）', () => {
  it('配置了上限：超过上限为橙色并提示空闲后压缩', () => {
    const base = { contextLimit: 400_000, contextLimitSource: 'config' as const, contextModelWindow: 1_000_000, contextAt: '2026-11-13T09:23:33.620Z' }
    const under = contextView({ ...base, contextTokens: 200_000 })
    expect(under?.title).not.toContain('已超上限')
    expect(under?.level).toBe('ok')
    const over = contextView({ ...base, contextTokens: 450_000 })
    expect(over?.level).toBe('warn')
    expect(over?.title).toContain('已超上限，空闲后压缩')
    expect(over?.text).toBe('450k · 113%')
    expect(over?.barPercent).toBe(100)
  })

  it('来源文案（本机看板 TK-61）：槽位带槽位名；被模型窗口截断时写明设的值与窗口', () => {
    const at = '2026-11-13T09:23:33.620Z'
    // 跟随槽位、未截断：上限 400k（槽位 worker-high）
    expect(contextView({ contextTokens: 100, contextLimit: 400_000, contextLimitSource: 'slot', contextLimitSlot: 'worker-high', contextAt: at })?.title).toContain('上限 400k（槽位 worker-high）')
    // 跟随槽位、被截断：上限 200k（槽位 worker-low 设 400k，模型窗口 200k）
    expect(
      contextView({ contextTokens: 100, contextLimit: 200_000, contextLimitSource: 'slot', contextLimitSlot: 'worker-low', contextLimitBeforeWindow: 400_000, contextModelWindow: 200_000, contextAt: at })?.title
    ).toContain('上限 200k（槽位 worker-low 设 400k，模型窗口 200k）')
    // 会话自己设置的：上限 400k（会话设置）
    expect(contextView({ contextTokens: 100, contextLimit: 400_000, contextLimitSource: 'config', contextAt: at })?.title).toContain('上限 400k（会话设置）')
    // 会话设置被截断：上限 200k（会话设置 400k，模型窗口 200k）
    expect(
      contextView({ contextTokens: 100, contextLimit: 200_000, contextLimitSource: 'config', contextLimitBeforeWindow: 400_000, contextModelWindow: 200_000, contextAt: at })?.title
    ).toContain('上限 200k（会话设置 400k，模型窗口 200k）')
  })
})

describe('contextView 上限来源（TK-92）', () => {
  it('悬停提示写明上限来源', () => {
    const base = { contextTokens: 100, contextLimit: 1_000_000, contextAt: '2026-11-13T09:23:33.620Z' }
    expect(contextView({ ...base, contextLimitSource: 'official' })?.title).toContain('上限来源：官方模型默认 1M')
    expect(contextView({ ...base, contextLimitSource: 'extended-suffix' })?.title).toContain('上限来源：第三方模型，配置带 [1m]')
    expect(contextView({ ...base, contextLimitSource: 'override' })?.title).toContain('上限来源：设置覆盖')
    expect(contextView({ ...base })?.title).not.toContain('上限来源')
  })
})

describe('contextView', () => {
  it('`62k · 31%`、进度条宽度、等级与悬停文本（精确 token 数、上限、更新时间）', () => {
    const v = contextView({ contextTokens: 62_345, contextLimit: 200_000, contextAt: '2026-11-13T09:23:33.620Z' })
    expect(v).toMatchObject({ text: '62k · 31%', level: 'ok' })
    expect(v?.barPercent).toBeCloseTo(31.17, 1)
    expect(v?.title).toContain('62,345 / 200,000 token（31.2%）')
    expect(v?.title).toContain('更新于 ')
  })

  it('超过 70% 为 warn，超过 90% 为 danger；进度条最多 100%', () => {
    expect(contextView({ contextTokens: 150_000, contextLimit: 200_000 })).toMatchObject({ text: '150k · 75%', level: 'warn' })
    expect(contextView({ contextTokens: 190_000, contextLimit: 200_000 })).toMatchObject({ level: 'danger' })
    expect(contextView({ contextTokens: 250_000, contextLimit: 200_000 })).toMatchObject({ barPercent: 100, level: 'danger' })
  })

  it('1M 窗口：62k 只占 6%', () => {
    expect(contextView({ contextTokens: 62_000, contextLimit: 1_000_000 })?.text).toBe('62k · 6%')
  })

  it('没读到占用 / 上限不合法 / 没有更新时间：不显示或不带更新时间', () => {
    expect(contextView({})).toBeUndefined()
    expect(contextView({ contextTokens: 100 })).toBeUndefined()
    expect(contextView({ contextTokens: 100, contextLimit: 0 })).toBeUndefined()
    expect(contextView({ contextTokens: 100, contextLimit: 1000 })?.title).not.toContain('更新于')
  })
})
