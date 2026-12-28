import { describe, expect, it } from 'vitest'
import type { TimelineEntry } from '../../src/shared/timeline'
import { barFade, newestInGroup } from '../../src/renderer/eventStyle'
import type { LayoutItem } from '../../src/renderer/timelineLayout'

const NEWEST = '2026-01-01T12:00:00.000Z'
const before = (min: number): string => new Date(Date.parse(NEWEST) - min * 60_000).toISOString()

describe('色条按与同组最新一条的时间差变淡（D-138、D-141）', () => {
  it('最新一条是原色，相差越久越淡，差一小时后不再变化且留有原色', () => {
    const fades = [0, 5, 15, 30, 60].map((m) => barFade(before(m), NEWEST, 'ev-post'))
    expect(fades[0]).toBe(0)
    expect(fades).toEqual([...fades].sort((a, b) => a - b))
    expect(new Set(fades).size).toBe(fades.length)
    expect(fades.at(-1)).toBeLessThan(1)
    expect(barFade(before(600), NEWEST, 'ev-post')).toBe(fades.at(-1))
  })

  it('告警、待处理的确认和未回答的提问不变淡，回答后变淡', () => {
    for (const c of ['ev-error', 'ev-warn', 'ev-notice-warn', 'ev-agent', 'ev-question']) expect(barFade(before(90), NEWEST, c)).toBe(0)
    expect(barFade(before(90), NEWEST, 'ev-question', true)).toBeGreaterThan(0)
  })

  it('比最新一条还晚、无法解析或不成组时保持原色', () => {
    expect(barFade(before(-5), NEWEST, 'ev-user')).toBe(0)
    expect(barFade('?', NEWEST, 'ev-user')).toBe(0)
    expect(barFade(before(90), undefined, 'ev-user')).toBe(0)
  })
})

describe('同组最新一条（D-141）', () => {
  const e = (seq: number): TimelineEntry => ({ seq, ts: before(100 - seq), actor: 'demo-architect', kind: 'message_to_user', text: `t${seq}`, message: true })
  const row = (seq: number): LayoutItem => ({ type: 'event', event: e(seq) })
  const object = (...seqs: number[]): LayoutItem => ({ type: 'object', object: 'D-1', events: seqs.map(e), hidden: 0, start: e(seqs[0] ?? 0) })
  const fold = (seq: number): LayoutItem => ({ type: 'group', key: seq, events: [e(seq)], levels: new Map(), summary: { count: 1, from: '', to: '', segments: [] } }) as unknown as LayoutItem
  const newest = (items: LayoutItem[], grouped: number[] = []): Record<string, string> => Object.fromEntries(newestInGroup({ items, grouped: new Set(grouped) }))

  it('对象组、一条输入和它下面的回应各算一组，互不影响', () => {
    expect(newest([row(1), row(5), object(2, 3), row(4), row(9)], [5])).toEqual({ 1: e(5).ts, 5: e(5).ts, 2: e(3).ts, 3: e(3).ts, 4: e(4).ts, 9: e(9).ts })
  })

  it('组首折叠在事件里时，回应不算进前面那组', () => {
    expect(newest([object(1, 2), fold(3), row(8)], [8])).toEqual({ 1: e(2).ts, 2: e(2).ts, 8: e(8).ts })
  })

  it('时间线模式不分组：每条都是最新，全部原色', () => {
    const m = newestInGroup({ items: [row(1), row(50), row(90)], grouped: new Set() })
    for (const s of [1, 50, 90]) expect(barFade(e(s).ts, m.get(s), 'ev-post')).toBe(0)
  })
})
