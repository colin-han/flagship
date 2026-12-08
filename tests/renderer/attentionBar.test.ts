import { describe, expect, it } from 'vitest'
import type { Discussion, Task } from '@shared/types'
import { attentionItems, type AttentionInput } from '../../src/renderer/attentionBar'

const d = (id: string, status: Discussion['status'], updatedAt: string): Discussion => ({ id, title: `t-${id}`, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: updatedAt, updatedAt, body: '' }) as Discussion
const t = (id: string, comments: Task['comments']): Task => ({ id, title: `title-${id}`, status: 'in_progress', priority: 'P1', createdBy: 'x', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', body: '', comments })

const base: AttentionInput = { discussions: [], discussionReads: {}, tasks: [], commentSeen: {}, slug: 'demo' }

describe('「新消息」摘要条（TK-457 / TK-464）', () => {
  it('没有未读事项：空列表（摘要条不显示）', () => {
    expect(attentionItems(base)).toEqual([])
    // 已读的讨论、没有回复的任务都不算
    expect(attentionItems({ ...base, discussions: [d('D-1', 'needs-user', '2026-12-01T00:00:00Z')], discussionReads: { 'D-1': 0 }, tasks: [t('TK-2', [])] })).toEqual([])
  })

  it('未读讨论计入，不论状态（不再只看 needs-user）；点击打开最近更新的那条', () => {
    const items = attentionItems({
      ...base,
      discussions: [d('D-1', 'needs-user', '2026-12-01T00:00:00Z'), d('D-2', 'needs-user', '2026-12-02T00:00:00Z'), d('D-3', 'discussing', '2026-12-03T00:00:00Z')],
    })
    // 与右栏同序：先按状态（needs-user 在前），再按最近更新
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'discussion', count: 3, label: '3 个讨论有新消息', ref: 'D-2' })
    expect(items[0].title).toBe('D-2 t-D-2\nD-1 t-D-1\nD-3 t-D-3')
  })

  it('已读的讨论不计入：已读但仍等你回答的讨论也不在这里', () => {
    const items = attentionItems({
      ...base,
      discussions: [d('D-1', 'needs-user', '2026-12-01T00:00:00Z'), d('D-2', 'needs-user', '2026-12-02T00:00:00Z')],
      discussionReads: { 'D-2': 0 },
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'discussion', count: 1, label: '1 个讨论有新消息', ref: 'D-1' })
  })

  it('Monitor 待批准与配置变更待确认不再出现在摘要条里', () => {
    // 输入里已没有这两类字段；只剩讨论与任务回复两类
    const items = attentionItems({ ...base, discussions: [d('D-1', 'needs-user', '2026-12-01T00:00:00Z')], discussionReads: { 'D-1': 0 } })
    expect(items).toEqual([])
    expect(attentionItems({ ...base, discussions: [d('D-2', 'needs-user', '2026-12-01T00:00:00Z')] }).map((i) => i.kind)).toEqual(['discussion'])
  })

  it('任务回复：已读水位之后的 agent 留言才算；用户自己的留言不算', () => {
    const tasks = [t('TK-1', [{ n: 1, author: 'user', body: 'q', at: '' }, { n: 2, author: 'p-worker-1', body: 'a', at: '' }])]
    expect(attentionItems({ ...base, tasks, commentSeen: { 'demo/TK-1': 2 } })).toEqual([])
    const [item] = attentionItems({ ...base, tasks, commentSeen: { 'demo/TK-1': 1 } })
    expect(item).toMatchObject({ kind: 'comment', count: 1, label: '1 个任务有新回复', ref: 'TK-1' })
    expect(attentionItems({ ...base, tasks: [t('TK-3', [{ n: 1, author: 'user', body: 'q', at: '' }])] })).toEqual([])
  })

  it('讨论在前、任务回复在后；悬停提示最多列 8 项，其余合并成一行', () => {
    const many = Array.from({ length: 10 }, (_, i) => d(`D-${i}`, 'needs-user', `2026-12-0${i % 9}T00:00:00Z`))
    const items = attentionItems({ ...base, discussions: many, tasks: [t('TK-1', [{ n: 1, author: 'p-worker-1', body: 'a', at: '' }])] })
    expect(items.map((i) => i.kind)).toEqual(['discussion', 'comment'])
    const title = items[0].title.split('\n')
    expect(title).toHaveLength(9)
    expect(title[8]).toBe('…还有 2 项')
  })
})
