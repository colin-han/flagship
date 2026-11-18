import { describe, expect, it } from 'vitest'
import { commentDraftKey, seenKey, unreadBadgeCount } from '../../src/renderer/commentLogic'
import { describeBlocker } from '../../src/renderer/updateLogic'
import type { TaskComment } from '../../src/shared/types'

const c = (n: number, author: string): TaskComment => ({ n, at: '2026-01-01 00:00', author, body: 'x' })

describe('留言未读角标', () => {
  const t = { comments: [c(1, 'user'), c(2, 'w1'), c(3, 'w1')] }
  it('只统计水位之后的非用户留言', () => {
    expect(unreadBadgeCount(t, {}, seenKey('p', 'TK-1'))).toBe(2)
    expect(unreadBadgeCount(t, { [seenKey('p', 'TK-1')]: 2 }, seenKey('p', 'TK-1'))).toBe(1)
    expect(unreadBadgeCount(t, { [seenKey('p', 'TK-1')]: 3 }, seenKey('p', 'TK-1'))).toBe(0)
  })
  it('不同项目的水位互不影响', () => {
    expect(unreadBadgeCount(t, { [seenKey('a', 'TK-1')]: 3 }, seenKey('b', 'TK-1'))).toBe(2)
  })
})

describe('留言草稿的重启阻塞描述', () => {
  it('指向任务详情与留言框', () => {
    const d = describeBlocker(`discussion-draft:${commentDraftKey('TK-7')}`)
    expect(d.label).toContain('TK-7')
    expect(d.target).toEqual({ kind: 'detail', ref: 'TK-7' })
    expect(d.focusKey).toBe('task-comment:TK-7')
  })
})
