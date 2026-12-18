import { describe, expect, it } from 'vitest'
import { setupChatCount, setupChatTitle } from '../../src/renderer/setupChatCardLogic'
import type { SetupChatLog } from '../../src/shared/setupChat'

const log: SetupChatLog = {
  slug: 'demo',
  createdAt: Date.parse('2026-12-17T08:30:00Z'),
  messages: [
    { role: 'user', text: '建一个 demo 项目', at: 1 },
    { role: 'tool', text: 'setup_settings', at: 2 },
    { role: 'assistant', text: '好的', at: 3 },
    { role: 'system', text: '已切换到仓库 /repo/demo', at: 4 }
  ]
}

describe('项目创建对话卡片（TK-520）', () => {
  it('条数只数用户与助手的话，不含工具摘要与系统提示', () => {
    expect(setupChatCount(log)).toBe(2)
  })
  it('标题：项目创建对话 · N 条 · 创建时间', () => {
    expect(setupChatTitle(log)).toMatch(/^项目创建对话 · 2 条 · .+/)
    expect(setupChatTitle({ ...log, createdAt: Number.NaN })).toBe('项目创建对话 · 2 条')
  })
})
