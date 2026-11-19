import { describe, expect, it } from 'vitest'
import { guardedSend, misdirectKeyDecision, type MisdirectDecision } from '../../src/renderer/misdirectLogic'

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

describe('misdirectKeyDecision（TK-177）', () => {
  const target = { slug: 'lupin', name: 'lupin' }
  it('Enter 改发到推荐项目，Esc 仍发到当前项目（confirmed）', () => {
    expect(misdirectKeyDecision({ key: 'Enter' }, target)).toEqual({ kind: 'forward', slug: 'lupin', name: 'lupin' })
    expect(misdirectKeyDecision({ key: 'Escape' }, target)).toEqual({ kind: 'send', confirmed: true })
  })
  it('输入法组合中的 Enter、按住重复的事件忽略；其他键无映射；取消不绑快捷键', () => {
    expect(misdirectKeyDecision({ key: 'Enter', isComposing: true }, target)).toBeNull()
    expect(misdirectKeyDecision({ key: 'Enter', keyCode: 229 }, target)).toBeNull()
    expect(misdirectKeyDecision({ key: 'Enter', repeat: true }, target)).toBeNull()
    expect(misdirectKeyDecision({ key: 'a' }, target)).toBeNull()
    expect(misdirectKeyDecision({ key: 'Backspace' }, target)).toBeNull()
  })
})
