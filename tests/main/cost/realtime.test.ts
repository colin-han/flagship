import { describe, expect, it } from 'vitest'
import type { MinuteRow } from '../../../src/main/cost/minuteStore'
import { costRealtime, minuteRowCost, tenMinuteLabel, tenMinuteStart, type CostRealtimeProject } from '../../../src/main/cost/queries'
import type { ModelPrice } from '../../../src/shared/cost'

/** 本地时间 2026-11-27 10:23:30：当前桶是 10:20 */
const NOW = new Date(2026, 10, 27, 10, 23, 30).getTime()
const at = (h: number, m: number): string => new Date(new Date(2026, 10, 27, h, m).getTime()).toISOString()
const row = (minute: string, over: Partial<MinuteRow> = {}): MinuteRow => ({ minute, agent: 'p-worker-1', model: 'claude-sonnet-5-5', input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, messages: 1, ...over })
const proj = (rows: MinuteRow[], slug = 'p', name = 'P'): CostRealtimeProject => ({
  slug,
  name,
  rows,
  sessions: new Map([
    [`${slug}-worker-1`, { role: 'worker-1' }],
    [`${slug}-reviewer`, { role: 'reviewer' }]
  ])
})

describe('10 分钟分桶', () => {
  it('桶按本地时间对齐整 10 分钟，标签 YYYY-MM-DD HH:MM', () => {
    expect(tenMinuteLabel(tenMinuteStart(NOW))).toBe('2026-11-27 10:20')
    expect(tenMinuteLabel(tenMinuteStart(new Date(2026, 10, 27, 10, 9, 59).getTime()))).toBe('2026-11-27 10:00')
  })

  it('范围内每个桶都有（没有消耗补 0），最右侧是进行中的当前桶；范围决定桶数', () => {
    const rt = costRealtime([proj([row(at(10, 3)), row(at(10, 4)), row(at(10, 21))])], { range: '6h', series: 'total' }, undefined, NOW)
    expect(rt.timeline.buckets).toHaveLength(36)
    expect(rt.timeline.buckets.at(-1)).toBe('2026-11-27 10:20')
    expect(rt.currentBucket).toBe('2026-11-27 10:20')
    expect(rt.timeline.buckets[0]).toBe('2026-11-27 04:30')
    const pts = rt.timeline.series[0].points
    expect(pts).toHaveLength(36)
    const by = new Map(pts.map((p) => [p.bucket, p]))
    expect(by.get('2026-11-27 10:00')?.costUsd).toBeCloseTo(20, 6) // 两分钟合并进同一个桶：2 × $10
    expect(by.get('2026-11-27 10:20')?.costUsd).toBeCloseTo(10, 6)
    expect(by.get('2026-11-27 10:10')?.costUsd).toBe(0)
    expect(costRealtime([], { range: '24h', series: 'total' }, undefined, NOW).timeline.buckets).toHaveLength(144)
    expect(costRealtime([], { range: '3d', series: 'total' }, undefined, NOW).timeline.buckets).toHaveLength(432)
  })

  it('超出范围的行与未来的行不计入曲线', () => {
    const rt = costRealtime([proj([row(at(3, 0)), row(at(11, 30))])], { range: '6h', series: 'total' }, undefined, NOW)
    expect(rt.timeline.series[0].points.every((p) => p.costUsd === 0)).toBe(true)
  })

  it('没有任何数据时总计系列仍存在（全 0）', () => {
    const rt = costRealtime([proj([])], { range: '6h', series: 'total' }, undefined, NOW)
    expect(rt.timeline.series.map((s) => s.key)).toEqual(['total'])
  })

  it('系列：总计 / 按项目 / 按 agent（会话名折算为角色）', () => {
    const rows = [row(at(10, 21)), row(at(10, 22), { agent: 'p-reviewer', output: 2_000_000 })]
    const other = proj([row(at(10, 21))], 'q', 'Q')
    const byProject = costRealtime([proj(rows), other], { range: '6h', series: 'project' }, undefined, NOW)
    expect(byProject.timeline.series.map((s) => [s.key, s.label])).toEqual([
      ['p', 'P'],
      ['q', 'Q']
    ])
    const byAgent = costRealtime([proj(rows)], { range: '6h', series: 'agent' }, undefined, NOW)
    expect(byAgent.timeline.series.map((s) => s.key)).toEqual(['p/reviewer', 'p/worker-1'])
    const total = costRealtime([proj(rows), other], { range: '6h', series: 'total' }, undefined, NOW)
    expect(total.timeline.series[0].points.at(-1)?.costUsd).toBeCloseTo(10 + 20 + 10, 6)
  })

  it('最近 10 分钟 / 最近 1 小时合计（与系列无关）', () => {
    const rows = [row(at(10, 20)), row(at(10, 14)), row(at(9, 30)), row(at(9, 10))]
    const rt = costRealtime([proj(rows)], { range: '6h', series: 'agent' }, undefined, NOW)
    expect(rt.tenMin.costUsd).toBeCloseTo(20, 6) // 10:20 与 10:14（距 NOW 9.5 分钟）在最近 10 分钟内
    expect(rt.hour.tokens).toBe(3_000_000) // 10:20、10:14、9:30（距 NOW 53.5 分钟）；9:10 已超过 1 小时
  })

  it('等效金额在查询时按当前价格折算：改价格后金额随之变化，入库的 token 不变', () => {
    const rows = [row(at(10, 21), { input: 1_000_000, output: 0 })]
    const q = { range: '6h', series: 'total' } as const
    const base = costRealtime([proj(rows)], q, undefined, NOW).timeline.series[0].points.at(-1)
    expect(base?.costUsd).toBeCloseTo(2, 6) // sonnet 输入 $2 / M
    const override: Record<string, ModelPrice> = { 'claude-sonnet-5-5': { input: 6, output: 30, cacheWrite: 7.5, cacheRead: 0.6 } }
    const changed = costRealtime([proj(rows)], q, override, NOW).timeline.series[0].points.at(-1)
    expect(changed?.costUsd).toBeCloseTo(6, 6)
    expect(changed?.tokens).toBe(base?.tokens)
  })

  it('人民币计价（GLM）单独记在 costCny；未知模型只统计 tokens', () => {
    const rows = [row(at(10, 21), { model: 'glm-4.7', input: 1_000_000, output: 0 }), row(at(10, 21), { model: 'mystery', input: 5, output: 0 })]
    const pt = costRealtime([proj(rows)], { range: '6h', series: 'total' }, undefined, NOW).timeline.series[0].points.at(-1)
    expect(pt?.costCny).toBeGreaterThan(0)
    expect(pt?.costUsd).toBe(0)
    expect(pt?.tokens).toBe(1_000_005)
  })
})

describe('minuteRowCost', () => {
  it('分档价按本行平均每条消息的 token 数选档', () => {
    const tiered: Record<string, ModelPrice> = {
      m: { input: 10, output: 10, cacheWrite: 0, cacheRead: 0, tiers: [{ inputLt: 1000, input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }] }
    }
    // 两条消息各 500 输入 token：平均 < 1000 → 用便宜档；合计 1000 若直接选档会命中基础价
    const r = minuteRowCost(row(at(10, 0), { model: 'm', input: 1000, output: 0, messages: 2 }), tiered)
    expect(r.cost).toBeCloseTo(1000 / 1e6, 9)
    expect(minuteRowCost(row(at(10, 0), { model: 'm', input: 1000, output: 0, messages: 1 }), tiered).cost).toBeCloseTo((1000 * 10) / 1e6, 9)
  })
})
