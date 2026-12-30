import { describe, expect, it } from 'vitest'
import { appendQuote, copyValueItems, discussionTopicItems, discussionRowItems, phaseRowItems, quoteMarkdown, taskBodyItems, taskRowItems } from '../../src/renderer/boardMenu'

const keys = (items: Array<{ key: string }>): string[] => items.map((i) => i.key)

describe('讨论主题菜单（TK-302）', () => {
  it('拷贝文字、拷贝为 Markdown、引用回复；改过才有「查看修改记录」', () => {
    expect(keys(discussionTopicItems({ body: 'q', edited: false }))).toEqual(['copy-text', 'copy-markdown', 'quote'])
    expect(keys(discussionTopicItems({ body: 'q', edited: true }))).toEqual(['copy-text', 'copy-markdown', 'quote', 'history'])
  })

  it('拷贝文字去掉 Markdown 标记，拷贝为 Markdown 保留原文；表单标记不进拷贝内容', () => {
    const items = discussionTopicItems({ body: '**好**的', edited: false })
    expect(items[0].action).toEqual({ type: 'copy', text: '好的' })
    expect(items[1].action).toEqual({ type: 'copy', text: '**好**的' })
    expect(items[2].action).toEqual({ type: 'quote', text: '**好**的' })
  })

  it('引用：每行加 > 前缀，追加到已有草稿时空一行', () => {
    expect(quoteMarkdown('a\n\nb')).toBe('> a\n>\n> b\n\n')
    expect(appendQuote('', 'x')).toBe('> x\n\n')
    expect(appendQuote('已有内容\n', 'x')).toBe('已有内容\n\n> x\n\n')
  })
})

describe('任务详情菜单（TK-302）', () => {
  it('正文与分支名只有拷贝', () => {
    expect(keys(taskBodyItems('## 背景'))).toEqual(['copy-text', 'copy-markdown'])
    expect(copyValueItems('分支名', 'task/TK-1')[0]).toMatchObject({ label: '拷贝分支名', action: { type: 'copy', text: 'task/TK-1' } })
  })
})

describe('右栏行菜单（TK-302）', () => {
  it('讨论行：打开、Pin / 取消 Pin、改状态（不含当前状态）、拷贝编号', () => {
    const items = discussionRowItems({ id: 'D-5', status: 'discussing', pinned: false })
    expect(keys(items)).toEqual(['open', 'pin', 'status-needs-user', 'status-answered', 'status-settled', 'copy-id'])
    expect(items[1].action).toEqual({ type: 'pin', id: 'D-5', pinned: true })
    expect(discussionRowItems({ id: 'D-5', status: 'settled', pinned: true })[1]).toMatchObject({ label: '取消 Pin', action: { pinned: false } })
    expect(items.find((i) => i.key === 'status-settled')?.action).toEqual({ type: 'set-status', id: 'D-5', status: 'settled' })
    expect(items.find((i) => i.key === 'status-needs-user')?.separator).toBe(true)
  })

  it('讨论行：传入已读信息时，有 agent 消息才有「标为已读 / 标为未读」（TK-306）', () => {
    const base = { id: 'D-5', status: 'discussing' as const, pinned: false }
    expect(discussionRowItems(base, { hasAgentMessage: false, unread: false }).some((i) => i.key === 'mark-read')).toBe(false)
    expect(discussionRowItems(base, { hasAgentMessage: true, unread: true })[2]).toMatchObject({ label: '标为已读', action: { type: 'mark-read', id: 'D-5', read: true } })
    expect(discussionRowItems(base, { hasAgentMessage: true, unread: false })[2]).toMatchObject({ label: '标为未读', action: { type: 'mark-read', id: 'D-5', read: false } })
  })

  it('任务行：等待中且可以跳过的任务有「现在就做」；拷贝编号与标题', () => {
    expect(keys(taskRowItems({ id: 'TK-1', title: '标题' }))).toEqual(['open', 'copy-id', 'copy-id-title'])
    const blocked = taskRowItems({ id: 'TK-1', title: '标题' }, { startNow: 'confirm' })
    expect(keys(blocked)).toEqual(['open', 'start-now', 'copy-id', 'copy-id-title'])
    expect(blocked[1]).toMatchObject({ label: '现在就做', action: { type: 'start-now', id: 'TK-1' } })
    expect(keys(taskRowItems({ id: 'TK-1', title: '标题' }, { startNow: 'none' }))).not.toContain('start-now')
    // 有不能跳过的事：照常显示，点了打开详情看原因
    expect(taskRowItems({ id: 'TK-1', title: '标题' }, { startNow: 'blocked' })[1]).toMatchObject({ label: '现在就做', action: { type: 'open', ref: 'TK-1' } })
    expect(blocked[3].action).toEqual({ type: 'copy', text: 'TK-1 标题' })
  })

  it('阶段行：打开 Roadmap、拷贝编号；菜单里没有任何危险操作', () => {
    const items = phaseRowItems('P-2', '@roadmap')
    expect(items.map((i) => [i.key, i.action])).toEqual([['open', { type: 'open', ref: '@roadmap' }], ['copy-id', { type: 'copy', text: 'P-2' }]])
    const all = [...discussionRowItems({ id: 'D-1', status: 'discussing' }), ...taskRowItems({ id: 'TK-1', title: 't' }, { startNow: 'direct' }), ...items]
    expect(all.some((i) => /cancel|archive|delete/.test(i.key))).toBe(false)
  })
})
