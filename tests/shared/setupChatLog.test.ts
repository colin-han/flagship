import { describe, expect, it } from 'vitest'
import { applyChatEvent, buildSetupChatLog, emptyChat, parseSetupChatLog, StreamJsonParser, type ChatEvent } from '../../src/shared/setupChat'

describe('buildSetupChatLog（TK-520）', () => {
  const msgs = [
    { id: 'u1', role: 'user' as const, text: '建一个项目' },
    { id: 'a1', role: 'assistant' as const, text: '好的' },
    { id: 'n1', role: 'system' as const, text: '已切换到仓库 /repo/demo' },
    { id: 'a2', role: 'assistant' as const, text: '  ' }
  ]
  it('按顺序合成：工具排在它发生时已有的消息之后，去 MCP 前缀；空文本消息丢掉；缺时间用 fallback', () => {
    const log = buildSetupChatLog(
      { slug: 'demo', createdAt: 99, fallbackAt: 7 },
      msgs,
      new Map([['u1', 1], ['a1', 2]]),
      [
        { name: 'Read', at: 1, after: 1 },
        { name: 'mcp__flagship__setup_create', at: 3, after: 3 }
      ]
    )
    expect(log).toEqual({
      slug: 'demo',
      createdAt: 99,
      messages: [
        { role: 'user', text: '建一个项目', at: 1 },
        { role: 'tool', text: 'Read', at: 1 },
        { role: 'assistant', text: '好的', at: 2 },
        { role: 'system', text: '已切换到仓库 /repo/demo', at: 7 },
        { role: 'tool', text: 'setup_create', at: 3 }
      ]
    })
  })
})

describe('parseSetupChatLog', () => {
  it('合法内容原样返回；坏行丢掉；没有消息或结构不对返回 null', () => {
    const ok = { slug: 'demo', createdAt: 1, messages: [{ role: 'user', text: 'hi', at: 1 }, { role: 'x', text: 'bad', at: 1 }, { role: 'tool', text: 'Read', at: 2 }] }
    expect(parseSetupChatLog(ok)).toEqual({ slug: 'demo', createdAt: 1, messages: [ok.messages[0], ok.messages[2]] })
    expect(parseSetupChatLog({ slug: 'demo', createdAt: 1, messages: [] })).toBeNull()
    expect(parseSetupChatLog({ slug: 1 })).toBeNull()
    expect(parseSetupChatLog(null)).toBeNull()
  })
})

describe('StreamJsonParser：工具调用事件带名字与 id（只用于留档）', () => {
  it('status 事件携带 tool；界面状态文字不变', () => {
    const p = new StreamJsonParser()
    const evs = p.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu1', name: 'mcp__flagship__setup_get' } } }))
    expect(evs).toEqual([{ t: 'status', text: '正在查看预览…', tool: { id: 'tu1', name: 'mcp__flagship__setup_get' } }])
    // reducer 不受 tool 字段影响
    const s = applyChatEvent(emptyChat(), evs[0] as ChatEvent)
    expect(s.status).toBe('正在查看预览…')
  })
})
