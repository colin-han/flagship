import { describe, expect, it } from 'vitest'
import { QuotaUsageService } from '../../src/main/quotaUsage'
import { QUOTA_USAGE_MIN_INTERVAL_MS, type QuotaReading, type QuotaUsageLimit, type QuotaUsageProvider } from '../../src/shared/quotaUsage'
import { manualClock } from '../helpers/clock'

const READING: QuotaReading = { fiveHour: { usedPct: 12, resetsAt: '2026-11-21T15:00:00.000Z' }, weekly: { usedPct: 61 } }

function setup(opts: { provider?: Partial<QuotaUsageProvider> & { read: QuotaUsageProvider['read'] }; limit?: () => QuotaUsageLimit | undefined } = {}) {
  const clock = manualClock(Date.parse('2026-11-21T10:00:00Z'))
  const logs: string[] = []
  let changes = 0
  const provider = opts.provider ? { name: 'fake', ...opts.provider } : undefined
  const svc = new QuotaUsageService({ ...(provider ? { provider } : {}), now: clock.now, officialLimit: opts.limit ?? (() => undefined), onChange: () => void changes++, log: (m) => void logs.push(m) })
  return { svc, clock, logs, changes: () => changes }
}

describe('QuotaUsageService（TK-266）', () => {
  it('没有 provider：额度未接入（source=none），refresh 什么也不做；有限额事件时退回它', async () => {
    const cur: { limit?: QuotaUsageLimit } = {}
    const { svc, changes } = setup({ limit: () => cur.limit })
    await svc.refresh()
    expect(svc.get()).toMatchObject({ source: 'none' })
    expect(svc.get().fiveHour).toBeUndefined()
    expect(changes()).toBe(0)
    cur.limit = { kind: '5h', resetsAt: '2026-11-21T13:00:00.000Z' }
    expect(svc.get()).toMatchObject({ source: 'limit-event', limited: cur.limit })
    expect(svc.remote()).toBeUndefined() // 没有数字不进手机快照
  })

  it('读到数字：输出两个窗口、updatedAt 与 source；通知变化；手机快照只含数字', async () => {
    const { svc, clock, changes } = setup({ provider: { name: 'oauth-usage', read: async () => READING } })
    await svc.refresh()
    expect(svc.get()).toEqual({ ...READING, updatedAt: new Date(clock.now()).toISOString(), source: 'oauth-usage' })
    expect(svc.remote()).toEqual({ ...READING, updatedAt: new Date(clock.now()).toISOString(), source: 'oauth-usage' })
    expect(changes()).toBe(1)
  })

  it('节流：5 分钟内最多读一次（含失败的尝试）；到点后再读；并发 refresh 共用一次读取', async () => {
    let calls = 0
    let release: (() => void) | undefined
    const { svc, clock } = setup({
      provider: {
        read: () => {
          calls++
          return new Promise<QuotaReading>((resolve) => {
            release = () => resolve(READING)
          })
        }
      }
    })
    const a = svc.refresh()
    const b = svc.refresh()
    expect(calls).toBe(1)
    release?.()
    await Promise.all([a, b])
    await svc.refresh()
    clock.advance(QUOTA_USAGE_MIN_INTERVAL_MS - 1)
    await svc.refresh()
    expect(calls).toBe(1)
    clock.advance(1)
    const c = svc.refresh()
    expect(calls).toBe(2)
    release?.()
    await c
  })

  it('失败：不抛异常，记录原因；不再展示过期数字，退回限额事件；节流窗口内不重试', async () => {
    let fail = false
    let calls = 0
    const cur: { limit?: QuotaUsageLimit } = {}
    const { svc, clock, logs } = setup({
      provider: {
        read: async () => {
          calls++
          if (fail) throw new Error('HTTP 503')
          return READING
        }
      },
      limit: () => cur.limit
    })
    await svc.refresh()
    expect(svc.get().fiveHour?.usedPct).toBe(12)
    fail = true
    cur.limit = { kind: 'weekly' }
    clock.advance(QUOTA_USAGE_MIN_INTERVAL_MS)
    await expect(svc.refresh()).resolves.toBeUndefined()
    const u = svc.get()
    expect(u.fiveHour).toBeUndefined()
    expect(u).toMatchObject({ source: 'limit-event', error: 'HTTP 503', limited: { kind: 'weekly' } })
    expect(logs.join('\n')).toContain('HTTP 503')
    await svc.refresh() // 节流窗口内不重试
    expect(calls).toBe(2)
    // 恢复后重新有数字，错误清除
    fail = false
    clock.advance(QUOTA_USAGE_MIN_INTERVAL_MS)
    await svc.refresh()
    expect(svc.get()).toMatchObject({ source: 'fake', fiveHour: { usedPct: 12 } })
    expect(svc.get().error).toBeUndefined()
  })

  it('读到空数据（两个窗口都没有）按失败处理', async () => {
    const { svc } = setup({ provider: { read: async () => ({}) } })
    await svc.refresh()
    expect(svc.get().error).toBe('响应里没有额度数据')
  })

  it('凭据和 token 不进日志、不进读数与快照：provider 报错里带 token 也会被抹掉', async () => {
    const token = 'sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const bearer = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abcdefghijklmnop'
    const { svc, logs } = setup({
      provider: {
        read: async () => {
          throw new Error(`401 Unauthorized, Authorization: Bearer ${bearer}, token=${token}`)
        }
      }
    })
    await svc.refresh()
    const all = JSON.stringify({ logs, usage: svc.get(), remote: svc.remote() })
    expect(all).not.toContain(token)
    expect(all).not.toContain(bearer)
    expect(all).not.toContain('sk-ant')
    expect(all).toContain('401 Unauthorized')
  })
})
