import { describe, expect, it } from 'vitest'
import type { FlagshipEvent } from '@shared/types'
import { applyEvents, countNeedsUser, withDraftBlockers } from '../../src/renderer/storeLogic'

const ev = (seq: number, text = `e${seq}`): FlagshipEvent => ({
  seq,
  ts: '2026-01-01T00:00:00Z',
  actor: 'user',
  kind: 'user_input',
  text
})

describe('applyEvents', () => {
  it('dedupes by seq and keeps order', () => {
    const s1 = applyEvents({ events: [ev(1), ev(2)] }, [ev(2, 'dup'), ev(3)])
    expect(s1.events.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(s1.events[1].text).toBe('e2')
  })

  it('sorts out-of-order arrivals by seq', () => {
    const s = applyEvents({ events: [ev(1), ev(4)] }, [ev(3), ev(2), ev(3, 'dup')])
    expect(s.events.map((e) => e.seq)).toEqual([1, 2, 3, 4])
  })

  it('returns the same state when nothing is new', () => {
    const state = { events: [ev(1)] }
    expect(applyEvents(state, [ev(1)])).toBe(state)
  })

  it('does not mutate the input', () => {
    const state = { events: [ev(2)] }
    applyEvents(state, [ev(1)])
    expect(state.events.map((e) => e.seq)).toEqual([2])
  })
})

describe('countNeedsUser', () => {
  it('counts needs-user discussions', () => {
    const d = (status: 'needs-user' | 'settled') => ({ status }) as never
    expect(countNeedsUser([d('needs-user'), d('settled'), d('needs-user')])).toBe(2)
  })
})

describe('withDraftBlockers', () => {
  it('非空草稿登记为 blocker，空白草稿不登记', () => {
    const r = withDraftBlockers(new Set(), { 'D-1': '回复', 'D-2': '  ' })
    expect([...r]).toEqual(['discussion-draft:D-1'])
  })
  it('草稿清空后撤销登记，其他 blocker 保持不变', () => {
    const r = withDraftBlockers(new Set(['main-entry', 'discussion-draft:D-1']), {})
    expect([...r]).toEqual(['main-entry'])
  })
  it('无变化时返回同一个 Set', () => {
    const prev = new Set(['main-entry', 'discussion-draft:D-1'])
    expect(withDraftBlockers(prev, { 'D-1': 'x' })).toBe(prev)
  })
})
