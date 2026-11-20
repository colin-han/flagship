import { describe, expect, it } from 'vitest'
import { disabledLabel, disablePresets, parseCustomUntil } from '../../src/renderer/workerDisableLogic'

describe('disablePresets', () => {
  it('白天：1 小时 / 今晚 22:00 / 明早 9:00（次日）', () => {
    const now = new Date(2026, 10, 20, 14, 30)
    const p = disablePresets(now)
    expect(p.map((x) => x.key)).toEqual(['none', '1h', 'tonight', 'morning', 'custom'])
    expect(new Date(p[1].until as string).getTime()).toBe(now.getTime() + 3600_000)
    expect(new Date(p[2].until as string)).toEqual(new Date(2026, 10, 20, 22, 0))
    expect(new Date(p[3].until as string)).toEqual(new Date(2026, 10, 21, 9, 0))
  })
  it('深夜：没有"今晚"；凌晨 3 点的"明早 9:00"是当天 9 点', () => {
    const late = disablePresets(new Date(2026, 10, 20, 23, 0))
    expect(late.map((x) => x.key)).not.toContain('tonight')
    const dawn = disablePresets(new Date(2026, 10, 21, 3, 0))
    expect(new Date(dawn.find((x) => x.key === 'morning')?.until as string)).toEqual(new Date(2026, 10, 21, 9, 0))
  })
})

describe('parseCustomUntil', () => {
  const now = new Date(2026, 10, 20, 12, 0)
  it('合法的未来时间 → ISO；空 / 非法 / 过去 → 错误', () => {
    expect(parseCustomUntil('2026-11-21T08:00', now)).toEqual({ until: new Date(2026, 10, 21, 8, 0).toISOString() })
    expect(parseCustomUntil('', now)).toHaveProperty('error')
    expect(parseCustomUntil('abc', now)).toHaveProperty('error')
    expect(parseCustomUntil('2026-11-20T11:00', now)).toHaveProperty('error')
  })
})

describe('disabledLabel', () => {
  it('带恢复时间 / 手动启用 / 原因', () => {
    const until = new Date(2026, 10, 21, 9, 5)
    expect(disabledLabel({ since: 'x', until: until.toISOString() }).text).toBe('已禁用 · 11-21 09:05 恢复')
    const manual = disabledLabel({ since: 'x', reason: '额度' })
    expect(manual.text).toBe('已禁用')
    expect(manual.title).toContain('手动启用前一直禁用')
    expect(manual.title).toContain('原因：额度')
  })
})
