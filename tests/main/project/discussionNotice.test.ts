import { describe, expect, it } from 'vitest'
import { discussionRecipients, discussionRepliedMessage, dispatchAnsweredReminder, dispatchDiscussionReplied } from '../../../src/main/project/discussionNotice'
import type { MessageKind } from '../../../src/main/project/delivery'

const names = { architect: 'p-architect', triage: 'p-triage', reviewer: 'p-reviewer', worker: 'p-worker', 'worker-2': 'p-worker-2' }
const d = (subscribers: string[]) => ({ id: 'D-3', title: '方案', subscribers })

const setup = () => {
  const sent: { to: string; key: string; text: string }[] = []
  return { sent, deps: { sessionNames: names, deliver: (to: string, key: string, text: string) => void sent.push({ to, key, text }) } }
}

describe('话题回复由 app 直接投递给订阅者（D-84 q1，TK-426）', () => {
  it('每个订阅者会话都收到注入；triage 不收到；内容含回复全文', () => {
    const { sent, deps } = setup()
    expect(dispatchDiscussionReplied(deps, d(['p-architect', 'p-worker']), '同意，先做 A', 7)).toEqual(['p-architect', 'p-worker'])
    expect(sent.map((s) => s.to)).toEqual(['p-architect', 'p-worker'])
    expect(sent.every((s) => s.text === '[input #7]\n[flagship-event] 用户回复了 D-3《方案》。回复内容：\n同意，先做 A')).toBe(true)
    expect(sent.some((s) => s.to === 'p-triage')).toBe(false)
  })
  it('表单答案逐题列出的正文原样带上', () => {
    const { sent, deps } = setup()
    const body = '1. 选哪个？ → A\n2. 备注 → 无'
    dispatchDiscussionReplied(deps, d(['p-worker']), body, 7)
    expect(sent[0].text).toContain(body)
    expect(discussionRepliedMessage(d([]), body)).toContain(body)
  })
  it('用户、app 事件 actor（含历史名 flagship）、已不存在的会话名都跳过', () => {
    expect(discussionRecipients(d(['user', 'flagship', 'flagship-app', 'p-gone', 'p-worker', 'p-worker']), names)).toEqual(['p-worker'])
  })
  it('没有任何会话订阅 → 回退 Architect；没有 Architect 则无人收到', () => {
    const { sent, deps } = setup()
    expect(dispatchDiscussionReplied(deps, d(['user', 'flagship-app']), 'x', 7)).toEqual(['p-architect'])
    expect(sent.map((s) => s.to)).toEqual(['p-architect'])
    expect(discussionRecipients(d([]), { worker: 'p-worker' })).toEqual([])
  })
  it('只有 triage 订阅时也不投给 triage，回退 Architect', () => {
    expect(discussionRecipients(d(['p-triage']), names)).toEqual(['p-architect'])
  })
  it('同一话题连续两次回复 key 不同（排队中不被去重吞掉）', () => {
    const { sent, deps } = setup()
    dispatchDiscussionReplied(deps, d(['p-worker']), 'a', 7)
    dispatchDiscussionReplied(deps, d(['p-worker']), 'b', 8)
    expect(new Set(sent.map((s) => s.key)).size).toBe(2)
  })
  it('用户回复按用户消息投递；answered 提醒是可丢的提醒（TK-582）', () => {
    const opts: unknown[] = []
    const deps = { sessionNames: names, deliver: (_to: string, _key: string, _text: string, kind: MessageKind) => void opts.push(kind) }
    dispatchDiscussionReplied(deps, d(['p-worker']), 'a', 7)
    dispatchAnsweredReminder(deps, d(['p-worker']), 35)
    expect(opts).toEqual(['user', 'reminder'])
  })
  it('answered 超时提醒也直接发给订阅者（回退 Architect），key 按话题号', () => {
    const { sent, deps } = setup()
    dispatchAnsweredReminder(deps, d(['p-worker', 'p-reviewer']), 35)
    expect(sent.map((s) => s.to)).toEqual(['p-worker', 'p-reviewer'])
    expect(sent[0].key).toBe('discussion-answered:D-3')
    expect(sent[0].text).toContain('D-3《方案》用户已回答超过 35 分钟')
    expect(sent[0].text).not.toContain('SendMessage')
    const fb = setup()
    dispatchAnsweredReminder(fb.deps, d([]), 40)
    expect(fb.sent.map((s) => s.to)).toEqual(['p-architect'])
  })
})
