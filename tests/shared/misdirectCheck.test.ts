import { describe, expect, it } from 'vitest'
import { buildMisdirectEvent, EXCERPT_MAX, excerptOf, MISDIRECT_DECISIONS, misdirectSummary, TIMELINE_HIDDEN_KINDS } from '../../src/shared/misdirectCheck'
import { decisionKindOf } from '../../src/renderer/misdirectLogic'

const hit = { slug: 'lupin', name: 'lupin', term: '日志' }

describe('buildMisdirectEvent（TK-178）', () => {
  it('三种选择各写出字段齐全的事件，摘要可读', () => {
    const send = buildMisdirectEvent('user', { source: 'app', decision: 'send_anyway', current: 'flagship', hit, text: '看下日志' })
    expect(send).toMatchObject({ actor: 'user', kind: 'misdirect_check', text: '防发错确认：仍发到 flagship（命中 lupin 的关键词 "日志"）', misdirect: { source: 'app', decision: 'send_anyway', current: 'flagship', hit, excerpt: '看下日志' } })
    const fwd = buildMisdirectEvent('user', { source: 'app', decision: 'forward', current: 'flagship', hit, text: 'x' })
    expect(fwd.text).toBe('防发错确认：改发到 lupin（命中 lupin 的关键词 "日志"）')
    expect(fwd.misdirect.decision).toBe('forward')
    const cancel = buildMisdirectEvent('user', { source: 'app', decision: 'cancel', current: 'flagship', hit, text: 'x' })
    expect(cancel.text).toBe('防发错确认：取消发送（命中 lupin 的关键词 "日志"）')
    expect(MISDIRECT_DECISIONS).toHaveLength(3)
  })
  it('triage 来源带 inputSeq；没有关键词时摘要不写命中', () => {
    const e = buildMisdirectEvent('p-triage', { source: 'triage', decision: 'send_anyway', current: 'flagship', hit: { ...hit, term: '' }, text: 'x', inputSeq: 7 })
    expect(e).toMatchObject({ actor: 'p-triage', inputSeq: 7, misdirect: { source: 'triage' } })
    expect(e.text).toBe('防发错确认：仍发到 flagship')
    expect(misdirectSummary({ decision: 'cancel', current: 'a', hit })).toContain('取消发送')
  })
  it('excerpt 截断到 200 个字符，不劈开代理对', () => {
    expect(excerptOf('a'.repeat(300))).toHaveLength(EXCERPT_MAX)
    const emoji = '😀'.repeat(250)
    const cut = excerptOf(emoji)
    expect(Array.from(cut)).toHaveLength(EXCERPT_MAX)
    expect(cut.endsWith('😀')).toBe(true)
    expect(excerptOf('短')).toBe('短')
  })
  it('时间线默认不显示 misdirect_check', () => {
    expect(TIMELINE_HIDDEN_KINDS.has('misdirect_check')).toBe(true)
    expect(TIMELINE_HIDDEN_KINDS.has('input_moved')).toBe(true)
    expect(TIMELINE_HIDDEN_KINDS.has('user_input')).toBe(false)
  })
  it('确认框的选择映射到记录类型', () => {
    expect(decisionKindOf({ kind: 'send', confirmed: true })).toBe('send_anyway')
    expect(decisionKindOf({ kind: 'forward', slug: 'a', name: 'a' })).toBe('forward')
    expect(decisionKindOf({ kind: 'cancel' })).toBe('cancel')
  })
})
