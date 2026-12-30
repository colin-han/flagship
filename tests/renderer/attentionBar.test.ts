import { describe, expect, it } from 'vitest'
import type { Discussion } from '@shared/types'
import { attentionItem, type AttentionInput } from '../../src/renderer/attentionBar'

const d = (id: string, status: Discussion['status'], updatedAt: string, title = `t-${id}`): Discussion =>
  ({ id, title, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: updatedAt, updatedAt, body: '' }) as Discussion

const base: AttentionInput = { discussions: [], discussionReads: {} }

describe('「等你回答」提醒条（TK-457 / TK-464 / TK-648）', () => {
  it('没有未读的等待回答讨论：不显示', () => {
    expect(attentionItem(base)).toBeNull()
    // 已读的等待回答讨论不算
    expect(attentionItem({ ...base, discussions: [d('D-1', 'needs-user', '2026-12-01T00:00:00Z')], discussionReads: { 'D-1': 0 } })).toBeNull()
  })

  it('讨论中、已定论、已关闭的讨论有新消息时不提醒', () => {
    const discussions = [d('D-1', 'discussing', '2026-12-01T00:00:00Z'), d('D-2', 'settled', '2026-12-01T00:00:00Z'), d('D-3', 'closed', '2026-12-01T00:00:00Z')]
    expect(attentionItem({ ...base, discussions })).toBeNull()
  })

  it('等待回答且未读时提醒；多个时显示「N 个讨论」，点击打开最近更新的那条', () => {
    const item = attentionItem({
      ...base,
      discussions: [d('D-1', 'needs-user', '2026-12-01T00:00:00Z'), d('D-2', 'needs-user', '2026-12-02T00:00:00Z'), d('D-3', 'discussing', '2026-12-03T00:00:00Z')],
    })
    expect(item).toMatchObject({ count: 2, label: '2 个讨论', ref: 'D-2' })
    expect(item?.title).toBe('D-2 t-D-2\nD-1 t-D-1')
  })

  it('只有一个时直接显示讨论编号和标题，过长截断', () => {
    expect(attentionItem({ ...base, discussions: [d('D-7', 'needs-user', '2026-12-01T00:00:00Z', '默认端口用哪个')] })).toMatchObject({ count: 1, label: 'D-7 默认端口用哪个', ref: 'D-7' })
    const long = attentionItem({ ...base, discussions: [d('D-8', 'needs-user', '2026-12-01T00:00:00Z', '这是一个非常非常长的讨论标题用来测试截断效果是否正常工作')] })
    // 按字符截断：前 28 个字符加省略号
    expect(long?.label).toBe(`${[...'D-8 这是一个非常非常长的讨论标题用来测试截断效果是否正常工作'].slice(0, 28).join('')}…`)
  })

  it('读过或答完后消失：已读的等待回答讨论不显示，已变为其他状态的讨论也不显示', () => {
    const ds = [d('D-1', 'needs-user', '2026-12-01T00:00:00Z'), d('D-2', 'needs-user', '2026-12-02T00:00:00Z')]
    expect(attentionItem({ ...base, discussions: ds, discussionReads: { 'D-2': 0 } })).toMatchObject({ count: 1, ref: 'D-1' })
    expect(attentionItem({ ...base, discussions: [d('D-1', 'discussing', '2026-12-01T00:00:00Z')] })).toBeNull()
  })

  it('没有任务回复的提醒：输入里不再有任务，任务留言不会出现在这里（右栏有未读标记）', () => {
    expect(attentionItem({ discussions: [], discussionReads: {} })).toBeNull()
  })
})
