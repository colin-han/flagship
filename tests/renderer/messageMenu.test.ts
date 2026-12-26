import { describe, expect, it } from 'vitest'
import type { FlagshipEvent } from '@shared/types'
import { markdownToPlainText, messageMenuItems, messageRefs, MAX_REF_ITEMS, type MessageMenuInput } from '../../src/renderer/messageMenu'

const ev = (over: Partial<FlagshipEvent> = {}): FlagshipEvent => ({ seq: 1, ts: '2026-01-01T00:00:00Z', actor: 'user', kind: 'user_input', text: 'hi', ...over })
const input = (over: Partial<Omit<MessageMenuInput, 'event'>> & { event?: Partial<FlagshipEvent> } = {}): MessageMenuInput => {
  const { event, ...rest } = over
  return { event: ev(event), moved: false, canMove: false, resendable: false, sessionNames: [], ...rest }
}
const keys = (i: MessageMenuInput): string[] => messageMenuItems(i).map((x) => x.key)

describe('messageMenuItems（TK-301）', () => {
  it('所有消息：拷贝文字、拷贝为 Markdown；可回复的类型加回复', () => {
    expect(keys(input({ event: { kind: 'message_to_user', actor: 'architect' } }))).toEqual(['copy-text', 'copy-markdown', 'reply'])
    expect(keys(input({ event: { kind: 'task_updated' as FlagshipEvent['kind'] } }))).toEqual(['copy-text', 'copy-markdown'])
  })
  it('详情面板里的回复是引用进输入框，显示为「引用回复」', () => {
    const label = (quote?: boolean): string | undefined => messageMenuItems(input({ ...(quote === undefined ? {} : { quote }) })).find((x) => x.key === 'reply')?.label
    expect([label(), label(false), label(true)]).toEqual(['回复', '回复', '引用回复'])
  })
  it('用户消息：能移走才有"移到其他项目…"，未送达才有"重新发送"', () => {
    expect(keys(input())).toEqual(['copy-text', 'copy-markdown', 'reply'])
    expect(keys(input({ canMove: true, resendable: true }))).toEqual(['copy-text', 'copy-markdown', 'reply', 'move', 'resend'])
  })
  it('已移走的消息：不提供回复 / 移动 / 重发', () => {
    expect(keys(input({ moved: true, canMove: true, resendable: true }))).toEqual(['copy-text', 'copy-markdown'])
  })
  it('非用户消息不出现移动 / 重发', () => {
    expect(keys(input({ event: { kind: 'message_to_user', actor: 'architect' }, canMove: true, resendable: true }))).toEqual(['copy-text', 'copy-markdown', 'reply'])
  })
  it('引用的任务 / 讨论 / 阶段各一项，最多 3 项；发送者是会话时加打开会话', () => {
    const items = messageMenuItems(input({ event: { kind: 'message_to_user', actor: 'flagship-worker-1', text: 'TK-1 TK-2 D-3 P-4 TK-1' }, sessionNames: ['flagship-worker-1'] }))
    expect(items.map((i) => i.key)).toEqual(['copy-text', 'copy-markdown', 'reply', 'ref:TK-1', 'ref:TK-2', 'ref:D-3', 'session'])
    expect(items.find((i) => i.key === 'ref:TK-1')?.separator).toBe(true)
    expect(items.find((i) => i.key === 'ref:TK-2')?.separator).toBeUndefined()
    expect(items.find((i) => i.key === 'session')?.action).toEqual({ type: 'open-session', name: 'flagship-worker-1' })
  })
  it('分组之间只有每组第一项带分隔线', () => {
    const items = messageMenuItems(input({ canMove: true, event: { text: 'TK-9' } }))
    expect(items.filter((i) => i.separator).map((i) => i.key)).toEqual(['move', 'ref:TK-9'])
  })
  it('会话显示名用于文案', () => {
    const items = messageMenuItems(input({ event: { actor: 'flagship-worker-1', kind: 'message_to_user' }, sessionNames: ['flagship-worker-1'], labelOf: () => 'W-H-1' }))
    expect(items.at(-1)?.label).toBe('打开会话 W-H-1')
  })
})

describe('messageRefs', () => {
  it('事件 ref 优先，正文去重按出现顺序，上限 3', () => {
    expect(messageRefs({ ref: 'D-9', text: 'TK-1 看 D-9 和 TK-2、TK-3、TK-4' })).toEqual(['D-9', 'TK-1', 'TK-2'])
    expect(MAX_REF_ITEMS).toBe(3)
  })
  it('不是编号的 ref 忽略；不匹配 xTK-1 这类嵌在单词里的', () => {
    expect(messageRefs({ ref: 'sessions', text: 'ABTK-1 无' })).toEqual([])
  })
})

describe('markdownToPlainText', () => {
  it('去掉常见 markdown 标记', () => {
    const md = '# 标题\n\n**加粗** 和 *斜体* 以及 `code`\n\n- 项一\n- 项二\n\n[链接](http://x.y) ![图](a.png)\n\n```ts\nconst a = 1\n```'
    expect(markdownToPlainText(md)).toBe('标题\n\n加粗 和 斜体 以及 code\n\n• 项一\n• 项二\n\n链接 图\n\nconst a = 1')
  })
})

describe('「知道了，以后不提醒」（本机看板 TK-28）', () => {
  it('error / notice 且有 issueKey 才有这一项', () => {
    expect(keys(input({ event: { kind: 'error' as FlagshipEvent['kind'], actor: 'flagship' }, issueKey: 'p:mcp' }))).toContain('ack-issue')
    expect(keys(input({ event: { kind: 'notice' as FlagshipEvent['kind'], actor: 'flagship' }, issueKey: 'p:mcp' }))).toContain('ack-issue')
    expect(keys(input({ event: { kind: 'error' as FlagshipEvent['kind'], actor: 'flagship' } }))).not.toContain('ack-issue')
    expect(keys(input({ event: { kind: 'user_input' }, issueKey: 'p:mcp' }))).not.toContain('ack-issue')
  })
  it('菜单项带分隔线，独立成组', () => {
    const items = messageMenuItems(input({ event: { kind: 'error' as FlagshipEvent['kind'], actor: 'flagship' }, issueKey: 'p:mcp' }))
    const ack = items.find((i) => i.key === 'ack-issue')
    expect(ack?.label).toBe('知道了，以后不提醒')
    expect(ack?.separator).toBe(true)
    expect(ack?.action).toEqual({ type: 'ack-issue' })
  })
})
