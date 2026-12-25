import { describe, expect, it } from 'vitest'
import { applyEvents } from '../../src/renderer/storeLogic'
import type { FlagshipEvent } from '../../src/shared/types'

const ev = (seq: number, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ({ seq, ts: 't', actor: 'user', kind: 'user_input', text: 'x', ...extra })
const sent = [{ session: 'demo-architect', at: 't' }]

describe('applyEvents', () => {
  it('已有的不变；多了送达记录的换成新的，旧的后到也不会退回去', () => {
    const s0 = { events: [ev(1), ev(2)] }
    expect(applyEvents(s0, [ev(1)])).toBe(s0)
    const s1 = applyEvents(s0, [ev(1, { deliveredTo: sent }), ev(3)])
    expect(s1.events.map((e) => [e.seq, e.deliveredTo?.length ?? 0])).toEqual([[1, 1], [2, 0], [3, 0]])
    expect(applyEvents(s1, [ev(1), ev(1, { deliveredTo: sent })])).toBe(s1)
  })
})
