import { describe, expect, it } from 'vitest'
import { decideFollowUp } from '../../src/shared/followUp'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'

/** 「接着上一条说」接到哪一条（TK-609）。 */

let seq = 0
const ev = (kind: EventKind, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ({ seq: ++seq, ts: '2026-12-08T10:00:00.000Z', actor: kind === 'user_input' ? 'user' : 'p-a', kind, text: kind, ...extra })
const input = (extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ev('user_input', extra)

describe('decideFollowUp', () => {
  it('跳过回应、讨论里发的、@ 对象的和已移走的，接到上一条主入口独立消息', () => {
    seq = 0
    const first = input()
    const moved = input()
    const events = [first, moved, ev('input_moved', { inputSeq: moved.seq }), input({ targetRef: 'D-1' }), input({ targetRef: 'TK-1', viaMention: true }), ev('message_to_user')]
    const last = input()
    expect(decideFollowUp([...events, last], last.seq, 'on').of).toBe(first.seq)
  })

  it('没有上一条时忽略', () => {
    seq = 0
    const only = input()
    expect(decideFollowUp([only], only.seq, 'on')).toMatchObject({ note: expect.stringContaining('已忽略') })
    expect(decideFollowUp([only], only.seq, 'on').of).toBeUndefined()
  })

  it('用户点「回复」、@ 了对象、在详情里发的消息不接受标记', () => {
    for (const extra of [{ replyTo: { seq: 1, actor: 'p-a', excerpt: 'x' } }, { mentions: ['p-a'] }, { configTargets: [{ kind: 'monitor' as const, id: 'M-1', name: 'm' }] }, { targetRef: 'D-1' }]) {
      seq = 0
      const a = input()
      const b = input(extra)
      expect(decideFollowUp([a, b], b.seq, 'on').of, JSON.stringify(extra)).toBeUndefined()
    }
  })

  it('不是主入口用户消息的编号忽略', () => {
    seq = 0
    const a = input()
    const b = ev('discussion_replied', { ref: 'D-1' })
    expect(decideFollowUp([a, b], b.seq, 'on').of).toBeUndefined()
  })

  it('撤销去掉标记；用户移出后再标记不生效', () => {
    seq = 0
    const a = input()
    const b = input({ followUpOf: a.seq })
    expect(decideFollowUp([a, b], b.seq, 'off').of).toBeNull()
    expect(decideFollowUp([a, b], b.seq, 'remove')).toMatchObject({ of: null, block: true })
    seq = 0
    const c = input()
    const d = input({ followUpBlocked: true })
    expect(decideFollowUp([c, d], d.seq, 'on').of).toBeUndefined()
  })
})
