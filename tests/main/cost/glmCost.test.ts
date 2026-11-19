import { describe, expect, it } from 'vitest'
import { addTo, costOf, currencyOf, effectivePrice, emptyTotals, priceOf } from '../../../src/main/cost/pricing'
import { costSummary, costTimeline, type CostProjectData } from '../../../src/main/cost/queries'
import type { UsageRecord } from '../../../src/main/cost/transcriptReader'
import { providerOf } from '../../../src/shared/cost'

const T0 = Date.parse('2026-11-19T09:00:00Z')
const rec = (id: string, n: string, m: string, o: Partial<UsageRecord> = {}): UsageRecord => ({ t: T0, id, sid: 's', n, m, i: 0, o: 0, cw: 0, cr: 0, ...o })
const M = 1_000_000

describe('GLM 内置价目（TK-191，人民币 / 百万 token）', () => {
  it('glm 型号都能匹配到价格，币种为 CNY；Claude 仍是美元', () => {
    for (const m of ['glm-4.7', 'glm-4.7-flashx', 'glm-4.7-flash', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx']) {
      expect(priceOf(m), m).toBeDefined()
      expect(currencyOf(priceOf(m))).toBe('CNY')
    }
    expect(currencyOf(priceOf('claude-sonnet-5-5'))).toBe('USD')
    expect(priceOf('GLM-5.3[1m]')).toBe(priceOf('glm-5.3'))
  })

  it('glm-5.3：输入 8、输出 28、缓存命中 2；缓存写入按 0（缓存存储限时免费）', () => {
    const c = costOf({ input: M, output: M, cacheWrite: M, cacheRead: M }, priceOf('glm-5.3'))
    expect(c).toBeCloseTo(8 + 28 + 0 + 2, 6)
  })

  it('glm-5.3-flash：输入 0.8、输出 2.8、缓存命中 0.23；glm-4.7-flash 免费', () => {
    expect(costOf({ input: M, output: M, cacheWrite: 0, cacheRead: M }, priceOf('glm-5.3-flash'))).toBeCloseTo(0.8 + 2.8 + 0.23, 6)
    expect(costOf({ input: M, output: M, cacheWrite: 0, cacheRead: M }, priceOf('glm-4.7-flash'))).toBe(0)
  })

  it('glm-4.7 按输入 / 输出长度分档', () => {
    const p = priceOf('glm-4.7')
    if (!p) throw new Error('no price')
    // 输入 <32K 且输出 <0.2K → 2 / 8 / 0.4
    expect(effectivePrice({ input: 1000, output: 100, cacheWrite: 0, cacheRead: 0 }, p)).toMatchObject({ input: 2, output: 8, cacheRead: 0.4 })
    // 输入 <32K 且输出 ≥0.2K → 3 / 14 / 0.6
    expect(effectivePrice({ input: 1000, output: 200, cacheWrite: 0, cacheRead: 0 }, p)).toMatchObject({ input: 3, output: 14, cacheRead: 0.6 })
    // 输入含缓存读：10K + 25K = 35K ≥ 32K → 4 / 16 / 0.8
    expect(effectivePrice({ input: 10_000, output: 50, cacheWrite: 0, cacheRead: 25_000 }, p)).toMatchObject({ input: 4, output: 16, cacheRead: 0.8 })
    expect(costOf({ input: M, output: 0, cacheWrite: 0, cacheRead: 0 }, p)).toBeCloseTo(4, 6) // 超大请求走最高档（基础价）
    expect(costOf({ input: 10_000, output: 100, cacheWrite: 0, cacheRead: 0 }, p)).toBeCloseTo((10_000 * 2 + 100 * 8) / M, 9)
  })

  it('设置里的覆盖可改币种与单价（国际站美元价）', () => {
    const override = { 'glm-5.3': { input: 1, output: 2, cacheWrite: 0, cacheRead: 0.5, currency: 'USD' as const } }
    expect(currencyOf(priceOf('glm-5.3', override))).toBe('USD')
    expect(costOf({ input: M, output: M, cacheWrite: 0, cacheRead: 0 }, priceOf('glm-5.3', override))).toBe(3)
  })

  it('providerOf：claude-* / glm-* / 其他', () => {
    expect(providerOf('claude-opus-5-5')).toBe('claude')
    expect(providerOf('GLM-5.3-flash')).toBe('glm')
    expect(providerOf('mystery')).toBe('other')
  })
})

describe('分币种 / 分提供方汇总', () => {
  it('addTo：美元与人民币分开累加，按提供方拆分；未定价不计金额但计消息', () => {
    const t = emptyTotals()
    const tk = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
    addTo(t, tk, 1.5, 'USD', 'claude')
    addTo(t, tk, 20, 'CNY', 'glm')
    addTo(t, tk, 8, 'CNY', 'glm')
    addTo(t, tk, undefined, 'USD', 'other')
    expect(t).toMatchObject({ messages: 4, costUsd: 1.5, costCny: 28, unpricedMessages: 1 })
    expect(t.providers).toEqual({ claude: { messages: 1, costUsd: 1.5, costCny: 0 }, glm: { messages: 2, costUsd: 0, costCny: 28 }, other: { messages: 1, costUsd: 0, costCny: 0 } })
  })

  const project = (): CostProjectData => ({
    slug: 'p',
    name: 'P',
    records: [
      rec('a', 'p-w1', 'claude-sonnet-5-5', { o: M }), // $10
      rec('b', 'p-w1', 'glm-5.3', { i: M, o: M }), // ¥36
      rec('c', 'p-w2', 'glm-5.3-flash', { i: M }), // ¥0.8
      rec('d', 'p-w2', 'mystery-model', { o: 5 })
    ],
    events: [],
    sessions: new Map([
      ['p-w1', { role: 'worker-1', group: 'worker' as const }],
      ['p-w2', { role: 'worker-2', group: 'worker' as const }]
    ]),
    tasks: new Map()
  })

  it('总计与按 agent：美元、人民币分开；GLM 花费可在 providers 里看到', () => {
    const s = costSummary([project()], {})
    expect(s.totals.costUsd).toBeCloseTo(10, 6)
    expect(s.totals.costCny).toBeCloseTo(36.8, 6)
    expect(s.totals.providers.glm).toMatchObject({ messages: 2 })
    expect(s.totals.providers.glm?.costCny).toBeCloseTo(36.8, 6)
    expect(s.totals.providers.claude?.costUsd).toBeCloseTo(10, 6)
    expect(s.totals.unpricedMessages).toBe(1)
    const w1 = s.projects[0].agents.find((a) => a.role === 'worker-1')
    expect(w1?.totals.costUsd).toBeCloseTo(10, 6)
    expect(w1?.totals.costCny).toBeCloseTo(36, 6)
    const w2 = s.projects[0].agents.find((a) => a.role === 'worker-2')
    expect(w2?.totals.costCny).toBeCloseTo(0.8, 6)
    expect(w2?.totals.providers.glm?.messages).toBe(1)
  })

  it('时间线：点上分别有 costUsd / costCny', () => {
    const t = costTimeline([project()], { range: {}, groupBy: 'day', series: 'total' })
    const pt = t.series[0].points[0]
    expect(pt.costUsd).toBeCloseTo(10, 6)
    expect(pt.costCny).toBeCloseTo(36.8, 6)
  })
})
