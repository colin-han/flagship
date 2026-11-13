import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '@shared/types'
import { groupTimeline, summarizeGroup } from '../../src/renderer/timelineGroups'

let seq = 0
const ev = (kind: EventKind, text: string = kind, ref?: string, ts = `2026-02-01T12:${String(seq).padStart(2, '0')}:00Z`): FlagshipEvent => ({
  seq: ++seq,
  ts,
  actor: 'a',
  kind,
  ref,
  text
})
const reset = (): void => {
  seq = 0
}

describe('groupTimeline', () => {
  it('user_input 与 post_to_user 独立成项，其间的其他事件合成一组', () => {
    reset()
    const events = [ev('user_input'), ev('routed'), ev('task_created'), ev('post_to_user'), ev('session_status')]
    const items = groupTimeline(events)
    expect(items.map((i) => i.type)).toEqual(['event', 'group', 'event', 'group'])
    const g = items[1]
    expect(g.type === 'group' && g.events.map((e) => e.kind)).toEqual(['routed', 'task_created'])
    expect(g.type === 'group' && g.key).toBe(2)
  })

  it('message_to_user 与旧的 post_to_user 一样默认展开；question_to_user 也默认展开', () => {
    reset()
    const items = groupTimeline([
      ev('user_input'),
      ev('task_created'),
      ev('message_to_user'),
      ev('discussion_created'),
      ev('question_to_user'),
      ev('post_to_user'),
      ev('merge_result')
    ])
    expect(items.map((i) => (i.type === 'event' ? i.event.kind : 'group'))).toEqual([
      'user_input',
      'group',
      'message_to_user',
      'group',
      'question_to_user',
      'post_to_user',
      'group'
    ])
  })

  it('开头与结尾的非展开事件各自成组', () => {
    reset()
    const items = groupTimeline([ev('session_started'), ev('error'), ev('user_input'), ev('merge_result')])
    expect(items.map((i) => i.type)).toEqual(['group', 'event', 'group'])
  })

  it('连续两条展开消息之间没有分组；只有展开消息时全是独立项', () => {
    reset()
    const items = groupTimeline([ev('user_input'), ev('post_to_user'), ev('post_to_user')])
    expect(items.map((i) => i.type)).toEqual(['event', 'event', 'event'])
  })

  it('空输入返回空；新事件追加进末尾分组时组键（首个 seq）不变', () => {
    reset()
    expect(groupTimeline([])).toEqual([])
    const base = [ev('user_input'), ev('task_created')]
    const before = groupTimeline(base)
    const after = groupTimeline([...base, ev('task_updated')])
    const key = (items: ReturnType<typeof groupTimeline>): number | undefined => items.find((i) => i.type === 'group')?.key
    expect(key(before)).toBe(key(after))
  })
})

describe('summarizeGroup', () => {
  it('任务取最后的状态，推断不到时只列任务号', () => {
    reset()
    const s = summarizeGroup([
      ev('task_created', '创建任务：A', 'TK-4'),
      ev('task_updated', '认领任务 TK-4（分支 task/x）', 'TK-4'),
      ev('task_updated', '更新任务 TK-4：状态 claimed → in_progress，追加进展', 'TK-4'),
      ev('merge_requested', '请求合并 TK-4（分支 x）', 'TK-4'),
      ev('merge_result', '已合并 TK-4', 'TK-4'),
      ev('task_updated', '更新任务 TK-5：追加进展', 'TK-5'),
      ev('merge_requested', '请求合并 TK-6', 'TK-6')
    ])
    expect(s.segments).toContain('任务 TK-4 → merged、TK-5、TK-6 → review')
    expect(s.segments).toContain('合并 1 成功')
    expect(s.count).toBe(7)
    expect(s.alert).toBe(false)
  })

  it('讨论：新建、回复次数与状态变化', () => {
    reset()
    const s = summarizeGroup([
      ev('discussion_replied', '回复讨论 D-1', 'D-1'),
      ev('discussion_replied', '回复讨论 D-1', 'D-1'),
      ev('discussion_status', '讨论 D-1 状态变为 settled', 'D-1'),
      ev('discussion_created', '创建讨论：x', 'D-2')
    ])
    expect(s.segments).toEqual(['讨论 D-1 回复 ×2 → settled、D-2 新建'])
  })

  it('合并打回与错误带警示，并计数', () => {
    reset()
    const s = summarizeGroup([
      ev('merge_result', '已合并 TK-1', 'TK-1'),
      ev('merge_result', '合并 TK-2 被驳回，冲突文件：a.ts', 'TK-2'),
      ev('error'),
      ev('session_env_mismatch')
    ])
    expect(s.alert).toBe(true)
    expect(s.segments).toContain('合并 1 成功 / 1 打回')
    expect(s.segments).toContain('任务 TK-1 → merged、TK-2 → rejected')
    expect(s.segments.at(-1)).toBe('⚠ 错误 2')
  })

  it('仅含打回（无 error）也算警示；普通事件不算', () => {
    reset()
    expect(summarizeGroup([ev('merge_result', '合并 TK-2 被驳回，冲突文件：无', 'TK-2')]).alert).toBe(true)
    expect(summarizeGroup([ev('routed'), ev('session_status')]).alert).toBe(false)
  })

  it('转发与会话计数；时间范围取首尾事件；任务过多时截断', () => {
    reset()
    const events = [ev('routed', 'r', undefined, '2026-02-01T10:00:00Z'), ev('session_started'), ev('session_status', 's', undefined, '2026-02-01T10:30:00Z')]
    const s = summarizeGroup(events)
    expect(s.segments).toEqual(['转发 ×1', '会话 ×2'])
    expect([s.from, s.to]).toEqual(['2026-02-01T10:00:00Z', '2026-02-01T10:30:00Z'])
    const many = Array.from({ length: 6 }, (_, i) => ev('task_created', 't', `TK-${i + 1}`))
    expect(summarizeGroup(many).segments[0]).toBe('任务 TK-1 → todo、TK-2 → todo、TK-3 → todo、TK-4 → todo 等 6 项')
  })
})
