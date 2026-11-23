import { describe, expect, it } from 'vitest'
import { REPLY_EXCERPT_MAX, isReplyable, mergeReplyMentions, replyExcerpt, replyIndex, replyPrefix, replyRecipient, replyToOf, withReplyPrefix } from '../../src/shared/reply'
import type { FlagshipEvent } from '../../src/shared/types'

const ev = (o: Partial<FlagshipEvent> & Pick<FlagshipEvent, 'seq' | 'kind'>): FlagshipEvent => ({ ts: '2026-11-18T08:30:00Z', actor: 'a', text: 'x', ...o })

describe('可回复的消息', () => {
  it('agent 消息 / 提问卡片 / 用户输入 / 错误可回复，流水事件不可', () => {
    for (const kind of ['message_to_user', 'post_to_user', 'question_to_user', 'user_input', 'error'] as const) expect(isReplyable({ kind })).toBe(true)
    for (const kind of ['task_updated', 'session_status', 'routed', 'monitor_created'] as const) expect(isReplyable({ kind })).toBe(false)
  })
})

describe('引用快照与前缀', () => {
  it('excerpt 取原文前 200 字（按码点）', () => {
    const long = '字'.repeat(300)
    expect([...replyExcerpt(long)]).toHaveLength(REPLY_EXCERPT_MAX)
    expect(replyToOf(ev({ seq: 3, kind: 'message_to_user', actor: 'p-architect', text: long })).excerpt).toBe('字'.repeat(200))
  })
  it('前缀格式：[回复 #seq 发送者 时间："摘要"] 后接正文；摘要内换行折成空格', () => {
    const r = { seq: 7, actor: 'p-architect', ts: 'not-a-date', excerpt: '第一行\n第二行' }
    expect(replyPrefix(r)).toBe('[回复 #7 p-architect："第一行 第二行"]\n')
    expect(withReplyPrefix('正文', r)).toBe('[回复 #7 p-architect："第一行 第二行"]\n正文')
    expect(withReplyPrefix('正文', undefined)).toBe('正文')
    expect(replyPrefix({ ...r, ts: '2026-11-18T08:30:00Z' })).toMatch(/^\[回复 #7 p-architect \d{2}:\d{2}：/)
  })
})

describe('收件人', () => {
  const names = { architect: 'p-architect', triage: 'p-triage' }
  it('发送者是本项目会话时就是它；app / 用户自己没有', () => {
    expect(replyRecipient('p-architect', names)).toBe('p-architect')
    for (const a of ['flagship-app', 'flagship', 'watchdog', 'user']) expect(replyRecipient(a, names)).toBeUndefined()
  })
  it('并入 @ 指名：去重、回复对象在前', () => {
    expect(mergeReplyMentions('p-architect', ['p-reviewer'])).toEqual(['p-architect', 'p-reviewer'])
    expect(mergeReplyMentions('p-architect', ['p-architect', 'p-reviewer'])).toEqual(['p-architect', 'p-reviewer'])
    expect(mergeReplyMentions(undefined, ['p-reviewer'])).toEqual(['p-reviewer'])
  })
})

describe('replyIndex', () => {
  it('收集每条原消息的回复，按时间顺序', () => {
    const rt = (seq: number) => ({ seq, actor: 'a', excerpt: 'x' })
    const m = replyIndex([ev({ seq: 1, kind: 'message_to_user' }), ev({ seq: 2, kind: 'user_input', replyTo: rt(1) }), ev({ seq: 3, kind: 'user_input' }), ev({ seq: 4, kind: 'user_input', replyTo: rt(1) })])
    expect(m.get(1)).toEqual([2, 4])
    expect(m.has(3)).toBe(false)
  })
})
