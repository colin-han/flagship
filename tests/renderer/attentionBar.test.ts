import { describe, expect, it } from 'vitest'
import type { AgentRequest } from '@shared/agentControl'
import type { MonitorView } from '@shared/monitor'
import type { Discussion, Task } from '@shared/types'
import { attentionItems, type AttentionInput } from '../../src/renderer/attentionBar'

const d = (id: string, status: Discussion['status'], updatedAt: string): Discussion => ({ id, title: `t-${id}`, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: updatedAt, updatedAt, body: '' }) as Discussion
const m = (name: string, approved: boolean, archived = false): MonitorView => ({ name, label: `M-${name}（${name}）`, sessionName: `p-${name}`, config: { approved, archived, enabled: true }, status: { state: 'stopped' } }) as unknown as MonitorView
const r = (id: string, seq: number, status: AgentRequest['status']): AgentRequest => ({ id, seq, status, tool: 'flagship_project_update', callerLabel: 'W-0（Architect）' }) as AgentRequest
const t = (id: string, comments: Task['comments']): Task => ({ id, title: `title-${id}`, status: 'in_progress', priority: 'P1', createdBy: 'x', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', body: '', comments })

const base: AttentionInput = { discussions: [], monitors: [], agentRequests: [], tasks: [], commentSeen: {}, slug: 'demo' }

describe('「待你处理」摘要条（TK-457）', () => {
  it('没有待处理事项：空列表（摘要条不显示）', () => {
    expect(attentionItems(base)).toEqual([])
    expect(attentionItems({ ...base, discussions: [d('D-1', 'discussing', '2026-12-01T00:00:00Z')], monitors: [m('a', true), m('b', false, true)], agentRequests: [r('C-1', 1, 'approved')] })).toEqual([])
  })

  it('四类分别计数，顺序固定；讨论点击打开最近更新的那条，Monitor 打开第一个待批准的详情', () => {
    const items = attentionItems({
      ...base,
      discussions: [d('D-1', 'needs-user', '2026-12-01T00:00:00Z'), d('D-2', 'needs-user', '2026-12-02T00:00:00Z'), d('D-3', 'answered', '2026-12-03T00:00:00Z')],
      monitors: [m('m-1', true), m('m-2', false)],
      agentRequests: [r('C-2', 2, 'pending'), r('C-1', 1, 'pending'), r('C-0', 0, 'expired')],
      tasks: [t('TK-1', [{ n: 1, author: 'user', body: 'q', at: '2026-12-01T00:00:00Z' }, { n: 2, author: 'p-worker-1', body: 'a', at: '2026-12-01T00:01:00Z', replyTo: 1 }]), t('TK-2', [])]
    })
    expect(items.map((i) => [i.kind, i.count, i.label, i.ref])).toEqual([
      ['discussion', 2, '2 个讨论等你回答', 'D-2'],
      ['monitor', 1, '1 个 Monitor 待批准', 'monitor:m-2'],
      ['agent', 2, '2 个配置变更待确认', undefined],
      ['comment', 1, '1 个任务有新回复', 'TK-1']
    ])
    expect(items[0].title).toBe('D-2 t-D-2\nD-1 t-D-1')
    expect(items[2].title.split('\n')[0]).toBe('C-1 flagship_project_update（W-0（Architect））')
  })

  it('任务回复：已读水位之后的 agent 留言才算；用户自己的留言不算', () => {
    const tasks = [t('TK-1', [{ n: 1, author: 'user', body: 'q', at: '' }, { n: 2, author: 'p-worker-1', body: 'a', at: '' }])]
    expect(attentionItems({ ...base, tasks, commentSeen: { 'demo/TK-1': 2 } })).toEqual([])
    expect(attentionItems({ ...base, tasks, commentSeen: { 'demo/TK-1': 1 } })[0]?.kind).toBe('comment')
    expect(attentionItems({ ...base, tasks: [t('TK-3', [{ n: 1, author: 'user', body: 'q', at: '' }])] })).toEqual([])
  })

  it('悬停提示最多列 8 项，其余合并成一行', () => {
    const many = Array.from({ length: 10 }, (_, i) => d(`D-${i}`, 'needs-user', `2026-12-0${i % 9}T00:00:00Z`))
    const title = attentionItems({ ...base, discussions: many })[0].title.split('\n')
    expect(title).toHaveLength(9)
    expect(title[8]).toBe('…还有 2 项')
  })
})
