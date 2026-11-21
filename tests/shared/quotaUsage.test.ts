import { describe, expect, it } from 'vitest'
import { parseUsageResponse, quotaFallbackText, quotaWindowText, sanitizeReason, toRemoteQuota, QUOTA_NOT_CONNECTED, type QuotaUsage } from '../../src/shared/quotaUsage'

const usage = (o: Partial<QuotaUsage> = {}): QuotaUsage => ({ updatedAt: '2026-11-21T10:00:00.000Z', source: 'none', ...o })

describe('parseUsageResponse（/api/oauth/usage 形状）', () => {
  it('取 five_hour / seven_day 的 utilization 与 resets_at，其余桶和字段丢弃', () => {
    const r = parseUsageResponse({
      five_hour: { utilization: 8.5, resets_at: '2026-11-21T15:00:00.000Z' },
      seven_day: { utilization: 77, resets_at: '2026-11-25T00:00:00Z' },
      seven_day_sonnet: { utilization: 3, resets_at: null },
      extra_usage: null,
      access_token: 'must-not-leak'
    })
    expect(r).toEqual({ fiveHour: { usedPct: 8.5, resetsAt: '2026-11-21T15:00:00.000Z' }, weekly: { usedPct: 77, resetsAt: '2026-11-25T00:00:00.000Z' } })
    expect(JSON.stringify(r)).not.toContain('must-not-leak')
  })
  it('只有一个窗口也算读到；百分比夹在 0~100；resets_at 缺失 / 非法则省略', () => {
    expect(parseUsageResponse({ five_hour: { utilization: 130, resets_at: 'not-a-date' } })).toEqual({ fiveHour: { usedPct: 100 } })
    expect(parseUsageResponse({ seven_day: { utilization: -4 } })).toEqual({ weekly: { usedPct: 0 } })
  })
  it('字段变化 / 不是对象 / 两个窗口都读不到：返回 undefined', () => {
    expect(parseUsageResponse(null)).toBeUndefined()
    expect(parseUsageResponse([])).toBeUndefined()
    expect(parseUsageResponse({})).toBeUndefined()
    expect(parseUsageResponse({ five_hour: { utilization: '8' }, seven_day: 5 })).toBeUndefined()
  })
})

describe('sanitizeReason：错误原因里不能带凭据', () => {
  it('抹掉 Bearer / sk- / Authorization / 长 token 串，并截断', () => {
    const token = 'abcDEF0123456789abcDEF0123456789abcDEF0123'
    const out = sanitizeReason(`请求失败 401 Authorization: Bearer ${token} sk-ant-oat01-secretsecret0123 ${token}`)
    expect(out).not.toContain(token)
    expect(out).not.toContain('secretsecret')
    expect(out).toContain('请求失败 401')
    expect(sanitizeReason('x'.repeat(500)).length).toBeLessThanOrEqual(200)
  })
  it('普通说明原样保留', () => {
    expect(sanitizeReason('网络超时（ETIMEDOUT）')).toBe('网络超时（ETIMEDOUT）')
  })
})

describe('展示文字', () => {
  const now = new Date(2026, 10, 21, 10, 0, 0).getTime()
  it('窗口：已用百分比 + 重置时间（今天显示 HH:MM）', () => {
    expect(quotaWindowText({ usedPct: 41.6 }, now)).toBe('已用 42%')
    const at = new Date(2026, 10, 21, 15, 30, 0)
    expect(quotaWindowText({ usedPct: 10, resetsAt: at.toISOString() }, now)).toBe('已用 10% · 15:30 重置')
  })
  it('没有数字：已触顶（带重置时间）/ 失败原因 / 额度未接入', () => {
    expect(quotaFallbackText(usage(), now)).toBe(QUOTA_NOT_CONNECTED)
    expect(quotaFallbackText(usage({ error: '网络超时' }), now)).toBe(`${QUOTA_NOT_CONNECTED}：网络超时`)
    const reset = new Date(2026, 10, 21, 13, 5, 0).toISOString()
    expect(quotaFallbackText(usage({ limited: { kind: '5h', resetsAt: reset }, error: '网络超时' }), now)).toBe('已触顶，预计 13:05 重置')
    expect(quotaFallbackText(usage({ limited: { kind: 'other' } }), now)).toBe('已触顶，重置时间未知')
  })
})

describe('toRemoteQuota：给手机快照只有数字', () => {
  it('有数字时只含窗口、updatedAt、source；没有数字（含只有限额事件）返回 undefined', () => {
    const q = usage({ fiveHour: { usedPct: 5 }, source: 'oauth-usage', error: 'x', limited: { kind: '5h' } })
    expect(toRemoteQuota(q)).toEqual({ fiveHour: { usedPct: 5 }, updatedAt: '2026-11-21T10:00:00.000Z', source: 'oauth-usage' })
    expect(toRemoteQuota(usage({ limited: { kind: '5h' } }))).toBeUndefined()
    expect(toRemoteQuota(usage())).toBeUndefined()
  })
})
