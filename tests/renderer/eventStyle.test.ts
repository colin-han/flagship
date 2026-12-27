import { describe, expect, it } from 'vitest'
import { barFade } from '../../src/renderer/eventStyle'

const NOW = Date.parse('2026-01-01T12:00:00Z')
const ago = (min: number): string => new Date(NOW - min * 60_000).toISOString()

describe('色条随时间变淡（D-138）', () => {
  it('刚到的是原色，之后越来越淡，一小时后不再变化且留有原色', () => {
    const fades = [0, 5, 15, 30, 60].map((m) => barFade(ago(m), NOW, 'ev-post'))
    expect(fades[0]).toBe(0)
    expect(fades).toEqual([...fades].sort((a, b) => a - b))
    expect(new Set(fades).size).toBe(fades.length)
    expect(fades.at(-1)).toBeLessThan(1)
    expect(barFade(ago(600), NOW, 'ev-post')).toBe(fades.at(-1))
  })

  it('告警、待处理的确认和未回答的提问不变淡，回答后变淡', () => {
    for (const c of ['ev-error', 'ev-warn', 'ev-notice-warn', 'ev-agent', 'ev-question']) expect(barFade(ago(90), NOW, c)).toBe(0)
    expect(barFade(ago(90), NOW, 'ev-question', true)).toBeGreaterThan(0)
  })

  it('时间在将来、无法解析或没有当前时间时保持原色', () => {
    expect(barFade(ago(-5), NOW, 'ev-user')).toBe(0)
    expect(barFade('?', NOW, 'ev-user')).toBe(0)
    expect(barFade(ago(90), undefined, 'ev-user')).toBe(0)
  })
})
