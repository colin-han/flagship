import { describe, expect, it } from 'vitest'
import { parseQuotaError, quotaBadgeText, quotaQueuedText,quotaResetText, quotaResumeAt, QUOTA_RESUME_DELAY_MS, QUOTA_RETRY_MS } from '../../src/shared/quota'

// 北京时间 2026-11-20 10:00 = UTC 02:00
const NOW = Date.UTC(2026, 10, 20, 2, 0, 0)
const bj = (y: number, mo: number, d: number, h: number, mi = 0, s = 0): number => Date.UTC(y, mo - 1, d, h - 8, mi, s)

describe('parseQuotaError：Claude 5 小时限额', () => {
  it('只有时刻：取 now 之后最近的这个时刻（今天）', () => {
    expect(parseQuotaError("You've hit your 5-hour limit · resets 2:10pm (Asia/Shanghai)", NOW)).toEqual({ kind: '5h', resetAt: bj(2026, 11, 20, 14, 10) })
  })
  it('时刻已经过了 → 明天同一时刻（跨天）', () => {
    expect(parseQuotaError("You've hit your 5-hour limit · resets 9am (Asia/Shanghai)", NOW)).toEqual({ kind: '5h', resetAt: bj(2026, 11, 21, 9, 0) })
  })
  it('跨月 / 跨年：12-31 晚上的限额在次日重置', () => {
    const now = bj(2026, 12, 31, 23, 0)
    expect(parseQuotaError("You've hit your 5-hour limit · resets 1:30am (Asia/Shanghai)", now)?.resetAt).toBe(bj(2027, 1, 1, 1, 30))
  })
  it('时区以括号里的为准（与本机时区无关）', () => {
    // 纽约 11-20 10:00 EST（UTC-5）= UTC 15:00：2pm 还没到 → 当天 19:00 UTC；9am 已过 → 次日 14:00 UTC
    const now = Date.UTC(2026, 10, 20, 15, 0, 0)
    expect(parseQuotaError("You've hit your 5-hour limit · resets 2pm (America/New_York)", now)?.resetAt).toBe(Date.UTC(2026, 10, 20, 19, 0, 0))
    expect(parseQuotaError("You've hit your 5-hour limit · resets 9am (America/New_York)", now)?.resetAt).toBe(Date.UTC(2026, 10, 21, 14, 0, 0))
  })
  it('12am / 12pm 按 12 小时制换算', () => {
    expect(parseQuotaError("You've hit your 5-hour limit · resets 12pm (Asia/Shanghai)", NOW)?.resetAt).toBe(bj(2026, 11, 20, 12, 0))
    expect(parseQuotaError("You've hit your 5-hour limit · resets 12am (Asia/Shanghai)", NOW)?.resetAt).toBe(bj(2026, 11, 21, 0, 0))
  })
})

describe('parseQuotaError：Claude 每周限额', () => {
  it('带日期无年份：取今年；已过去则取明年', () => {
    expect(parseQuotaError("You've hit your weekly limit · resets Oct 25 at 9am (Asia/Shanghai)", NOW)).toEqual({ kind: 'weekly', resetAt: bj(2027, 10, 25, 9, 0) })
    expect(parseQuotaError("You've hit your weekly limit · resets Nov 25 at 9am (Asia/Shanghai)", NOW)).toEqual({ kind: 'weekly', resetAt: bj(2026, 11, 25, 9, 0) })
  })
})

describe('parseQuotaError：GLM 1308', () => {
  it('取括号里的重置时间（北京时间）', () => {
    const t = 'API Error: Request rejected (429) · [1308][已达到 5 小时的使用上限。您的限额将在 2026-11-20 17:47:32 重置。][20261105141532556153b216504feb]'
    expect(parseQuotaError(t, NOW)).toEqual({ kind: '5h', resetAt: bj(2026, 11, 20, 17, 47, 32) })
  })
  it('每周上限 → weekly', () => {
    expect(parseQuotaError('API Error: Request rejected (429) · [1308][已达到每周的使用上限。您的限额将在 2026-11-25 00:00:00 重置。][x]', NOW)?.kind).toBe('weekly')
  })
})

describe('parseQuotaError：解析失败与非限额', () => {
  it('认出限额但没有重置时间 → resetAt 为空', () => {
    expect(parseQuotaError("You've hit your 5-hour limit", NOW)).toEqual({ kind: '5h' })
    expect(parseQuotaError('API Error: Request rejected (429) · [1308][已达到 5 小时的使用上限。][x]', NOW)).toEqual({ kind: '5h' })
  })
  it('时刻格式认不出 → 仍是限额，只是没有时间', () => {
    expect(parseQuotaError("You've hit your weekly limit · resets soonish", NOW)).toEqual({ kind: 'weekly' })
  })
  it('单模型限额 / rate_limit 标记 → other（没有重置时间）', () => {
    expect(parseQuotaError("You've reached your Fable limit. /model to switch models.", NOW)).toEqual({ kind: 'other' })
    expect(parseQuotaError('something odd', NOW, true)).toEqual({ kind: 'other' })
  })
  it('普通文本 / 其他 API 错误 → null', () => {
    expect(parseQuotaError('API Error: 500 internal server error', NOW)).toBeNull()
    expect(parseQuotaError('hello', NOW)).toBeNull()
    expect(parseQuotaError('', NOW)).toBeNull()
  })
})

describe('展示与恢复时间', () => {
  it('quotaResumeAt：有重置时间 → +1 分钟；没有 → 30 分钟后；已过去的重置时间从现在算', () => {
    expect(quotaResumeAt(NOW + 3600_000, NOW)).toBe(NOW + 3600_000 + QUOTA_RESUME_DELAY_MS)
    expect(quotaResumeAt(undefined, NOW)).toBe(NOW + QUOTA_RETRY_MS)
    expect(quotaResumeAt(NOW - 1000, NOW)).toBe(NOW + QUOTA_RESUME_DELAY_MS)
  })
  it('徽标：今天显示 HH:MM，其他日子带日期，未知给出提示', () => {
    const d = new Date(2026, 10, 20, 14, 10)
    const now = new Date(2026, 10, 20, 10, 0).getTime()
    expect(quotaResetText(d.getTime(), now)).toBe('14:10')
    expect(quotaResetText(new Date(2026, 10, 25, 9, 0).getTime(), now)).toBe('11-25 09:00')
    expect(quotaBadgeText({ resetAt: d.getTime() }, now)).toBe('限额中 · 14:10 重置')
    expect(quotaBadgeText({}, now)).toBe('限额中 · 重置时间未知')
    expect(quotaQueuedText({ resetAt: d.getTime() }, now)).toBe('排队中 · 预计 14:10 恢复（额度重置）')
    expect(quotaQueuedText({}, now)).toBe('排队中 · 额度恢复后补送（重置时间未知）')
  })
})
