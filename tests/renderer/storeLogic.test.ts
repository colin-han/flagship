import { describe, expect, it } from 'vitest'
import { applyEvents } from '../../src/renderer/storeLogic'
import type { FlagshipEvent } from '../../src/shared/types'

const ev = (seq: number): FlagshipEvent => ({ seq, ts: 't', actor: 'user', kind: 'user_input', text: 'x' })

describe('applyEvents', () => {
  it('已有的不变；乱序到达的按编号排好', () => {
    const s0 = { events: [ev(1), ev(3)] }
    expect(applyEvents(s0, [ev(1)])).toBe(s0)
    expect(applyEvents(s0, [ev(4), ev(2), ev(1)]).events.map((e) => e.seq)).toEqual([1, 2, 3, 4])
  })
})
