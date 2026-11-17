import { describe, expect, it } from 'vitest'
import { isLongQuestion, parseDiscussionBody, relativeTime, scrollTargetIndex } from '../../src/shared/discussionLog'

const body = (q: string, ...entries: string[]): string => `${q}\n\n## 讨论记录\n\n${entries.join('\n\n')}\n`
const entry = (at: string, author: string, text: string): string => `### ${at} · ${author}\n\n${text}`

describe('parseDiscussionBody', () => {
  it('问题陈述 + 多条记录', () => {
    const r = parseDiscussionBody(body('问题正文', entry('2026-11-17 10:00', 'flagship-architect', '提问'), entry('2026-11-17 10:05', 'user', '回答')))
    expect(r).toEqual({
      question: '问题正文',
      entries: [
        { at: '2026-11-17 10:00', author: 'flagship-architect', body: '提问' },
        { at: '2026-11-17 10:05', author: 'user', body: '回答' }
      ]
    })
  })

  it('正文里的普通 ### 与代码块里的条目头样式不切分', () => {
    const text = '### 方案 A\n- x\n\n```\n### 2026-11-17 10:30 · fake\n```\n\n结尾'
    const r = parseDiscussionBody(body('Q', entry('2026-11-17 10:00', 'a', text)))
    expect(r?.entries).toHaveLength(1)
    expect(r?.entries[0]?.body).toContain('### 方案 A')
    expect(r?.entries[0]?.body).toContain('fake')
  })

  it('没有记录：只有问题，entries 为空', () => {
    expect(parseDiscussionBody('Q\n\n## 讨论记录\n')).toEqual({ question: 'Q', entries: [] })
  })

  it('格式异常（没有讨论记录标题）返回 null 供兜底', () => {
    expect(parseDiscussionBody('随便一段 markdown\n### 2026-11-17 10:00 · a\nx')).toBeNull()
  })

  it('格式不对的 ### 行不算条目头', () => {
    const r = parseDiscussionBody(body('Q', entry('2026-11-17 10:00', 'a', '### 2026-11-17 · b\n内容')))
    expect(r?.entries).toHaveLength(1)
  })
})

describe('scrollTargetIndex', () => {
  const es = [
    { at: '', author: 'architect', body: '' },
    { at: '', author: 'user', body: '' },
    { at: '', author: 'worker-1', body: '' },
    { at: '', author: 'user', body: '' }
  ]
  it('needs-user：最近一条 agent 提问；否则最新一条；无条目 -1', () => {
    expect(scrollTargetIndex(es, 'needs-user')).toBe(2)
    expect(scrollTargetIndex(es, 'discussing')).toBe(3)
    expect(scrollTargetIndex([], 'needs-user')).toBe(-1)
    expect(scrollTargetIndex([{ at: '', author: 'user', body: '' }], 'needs-user')).toBe(0)
  })
})

describe('relativeTime / isLongQuestion', () => {
  const now = new Date(2026, 10, 17, 12, 0)
  it('相对时间', () => {
    expect(relativeTime('2026-11-17 12:00', now)).toBe('刚刚')
    expect(relativeTime('2026-11-17 11:30', now)).toBe('30 分钟前')
    expect(relativeTime('2026-11-17 09:00', now)).toBe('3 小时前')
    expect(relativeTime('2026-11-15 12:00', now)).toBe('2 天前')
    expect(relativeTime('2026-09-01 12:00', now)).toBe('2026-09-01')
    expect(relativeTime('bad', now)).toBe('bad')
  })
  it('长问题判定', () => {
    expect(isLongQuestion('短')).toBe(false)
    expect(isLongQuestion('a\n'.repeat(12))).toBe(true)
    expect(isLongQuestion('x'.repeat(800))).toBe(true)
  })
})
