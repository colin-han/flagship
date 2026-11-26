import { describe, expect, it } from 'vitest'
import { countUnreadDiscussions, initialReads, isDiscussionUnread, latestAgentMarker, parseReadsFile, readValueAfterMarkRead, readValueAfterMarkUnread, serializeReadsFile } from '../../src/shared/discussionReads'

const entry = (at: string, author: string, body = '内容'): string => `### 2026-01-01 ${at} · ${author}\n\n${body}\n`
const mk = (createdBy: string, entries: Array<[string, string]> = [], over: { id?: string; status?: 'needs-user' | 'discussing' } = {}) => ({
  id: over.id ?? 'D-1',
  status: over.status ?? ('discussing' as const),
  createdBy,
  body: `问题\n\n## 讨论记录\n\n${entries.map(([a, who]) => entry(a, who)).join('\n')}`
})

describe('latestAgentMarker（TK-306）', () => {
  it('agent 创建的讨论：问题陈述算第 0 条 agent 消息', () => {
    expect(latestAgentMarker(mk('flagship-architect'))).toBe(0)
  })
  it('取作者不是用户的最大序号；用户的回复不计', () => {
    expect(latestAgentMarker(mk('flagship-architect', [['10:00', 'user'], ['10:05', 'flagship-worker-1'], ['10:10', 'user']]))).toBe(2)
  })
  it('用户创建且只有用户发言：没有 agent 消息 = -1', () => {
    expect(latestAgentMarker(mk('user', [['10:00', 'user']]))).toBe(-1)
  })
  it('用户创建、agent 回复了：序号为条目序号', () => {
    expect(latestAgentMarker(mk('user', [['10:00', 'flagship-architect']]))).toBe(1)
  })
  it('app 自动追加的说明（如已修改问题陈述）也算 agent 消息', () => {
    const d = { id: 'D-1', createdBy: 'user', body: `问\n\n## 讨论记录\n\n${entry('10:00', 'flagship-worker-1', '已修改问题陈述（v2）：原因')}` }
    expect(latestAgentMarker(d)).toBe(1)
  })
  it('格式异常（没有讨论记录标题）：按问题陈述作者算', () => {
    expect(latestAgentMarker({ createdBy: 'architect', body: '只有一段' })).toBe(0)
    expect(latestAgentMarker({ createdBy: 'user', body: '只有一段' })).toBe(-1)
  })
})

describe('isDiscussionUnread / countUnreadDiscussions', () => {
  const d = mk('architect', [['10:00', 'user'], ['10:05', 'architect']])
  it('没有记录 = 未读；读到最新 = 已读；有更新的 agent 消息 = 又未读', () => {
    expect(isDiscussionUnread(d, {})).toBe(true)
    expect(isDiscussionUnread(d, { 'D-1': 2 })).toBe(false)
    expect(isDiscussionUnread(d, { 'D-1': 1 })).toBe(true)
  })
  it('没有 agent 消息的讨论永远不算未读', () => {
    expect(isDiscussionUnread(mk('user', [['10:00', 'user']]), {})).toBe(false)
  })
  it('用户自己回复不产生未读：读到最新后用户再回复仍是已读', () => {
    const after = mk('architect', [['10:00', 'user'], ['10:05', 'architect'], ['10:20', 'user']])
    expect(isDiscussionUnread(after, { 'D-1': 2 })).toBe(false)
  })
  it('计数', () => {
    const a = mk('architect', [], { id: 'D-1' })
    const b = mk('architect', [], { id: 'D-2' })
    expect(countUnreadDiscussions([a, b], { 'D-1': 0 })).toBe(1)
  })
})

describe('标为已读 / 未读的值', () => {
  const d = mk('architect', [['10:00', 'architect'], ['10:05', 'architect']])
  it('已读：读到最新，不回退', () => {
    expect(readValueAfterMarkRead(d, undefined)).toBe(2)
    expect(readValueAfterMarkRead(d, 5)).toBe(5)
  })
  it('未读：退回到最新之前，恰好重新变成未读', () => {
    const v = readValueAfterMarkUnread(d)
    expect(isDiscussionUnread({ ...d, id: 'D-1' }, { 'D-1': v })).toBe(true)
    expect(isDiscussionUnread({ ...d, id: 'D-1' }, { 'D-1': readValueAfterMarkRead(d, v) })).toBe(false)
  })
})

describe('initialReads（迁移）', () => {
  it('现有讨论都视为已读，needs-user 的除外；没有 agent 消息的不写', () => {
    const r = initialReads([
      mk('architect', [['10:00', 'architect']], { id: 'D-1' }),
      mk('architect', [], { id: 'D-2', status: 'needs-user' }),
      mk('user', [['10:00', 'user']], { id: 'D-3' })
    ])
    expect(r).toEqual({ 'D-1': 1 })
  })
})

describe('读写已读文件', () => {
  it('往返；损坏 / 不合法返回 null；过滤非法键', () => {
    expect(parseReadsFile(serializeReadsFile({ 'D-1': 3 }))).toEqual({ 'D-1': 3 })
    expect(parseReadsFile('不是 json')).toBeNull()
    expect(parseReadsFile('[]')).toBeNull()
    expect(parseReadsFile('{"reads":[1]}')).toBeNull()
    expect(parseReadsFile('{"reads":{"D-1":2,"x":1,"D-2":"a"}}')).toEqual({ 'D-1': 2 })
  })
})
