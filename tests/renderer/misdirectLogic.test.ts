import { describe, expect, it } from 'vitest'
import { guardedSend, type MisdirectDecision } from '../../src/renderer/misdirectLogic'

function run(decision: MisdirectDecision) {
  const calls: string[] = []
  return {
    calls,
    result: guardedSend({
      text: 'hi',
      confirm: () => Promise.resolve(decision),
      send: (confirmed) => Promise.resolve(void calls.push(confirmed ? 'send:confirmed' : 'send')),
      forward: (slug) => Promise.resolve(void calls.push(`forward:${slug}`))
    })
  }
}

describe('guardedSend：发送前防发错项目的流程', () => {
  it('没命中 / 仍发到当前项目：只 send', async () => {
    const r = run({ kind: 'send' })
    expect(await r.result).toBe('sent')
    expect(r.calls).toEqual(['send'])
  })
  it('TK-148：弹框后选"仍发到本项目"，send 带 confirmed', async () => {
    const r = run({ kind: 'send', confirmed: true })
    expect(await r.result).toBe('sent')
    expect(r.calls).toEqual(['send:confirmed'])
  })
  it('改发：只 forward 到目标项目，不 send', async () => {
    const r = run({ kind: 'forward', slug: 'lupin', name: 'Lupin' })
    expect(await r.result).toBe('forwarded')
    expect(r.calls).toEqual(['forward:lupin'])
  })
  it('取消：什么都不发，返回 cancelled（调用方据此保留草稿）', async () => {
    const r = run({ kind: 'cancel' })
    expect(await r.result).toBe('cancelled')
    expect(r.calls).toEqual([])
  })
})
