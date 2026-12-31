import { describe, expect, it } from 'vitest'
import { diffRows, questionEditedReason, questionRevisions, shortTime, wordDiff, defaultExpanded, editedVersionOf, isEntryExpanded, lineDiff, parseDiscussionBody, questionEditedText, splitDiscussionBody, previewText, setAllOverrides, relativeTime, scrollTargetIndex } from '../src'

const body = (q: string, ...entries: string[]): string => `${q}\n\n## 讨论记录\n\n${entries.join('\n\n')}\n`
const entry = (at: string, author: string, text: string): string => `### ${at} · ${author}\n\n${text}`

describe('parseDiscussionBody', () => {
  it('正文 + 多条记录', () => {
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

describe('relativeTime', () => {
  const now = new Date(2026, 10, 17, 12, 0)
  it('相对时间', () => {
    expect(relativeTime('2026-11-17 12:00', now)).toBe('刚刚')
    expect(relativeTime('2026-11-17 11:30', now)).toBe('30 分钟前')
    expect(relativeTime('2026-11-17 09:00', now)).toBe('3 小时前')
    expect(relativeTime('2026-11-15 12:00', now)).toBe('2 天前')
    expect(relativeTime('2026-09-01 12:00', now)).toBe('2026-09-01')
    expect(relativeTime('bad', now)).toBe('bad')
  })
})

describe('折叠展开（TK-123）', () => {
  const es = (authors: string[]): { at: string; author: string; body: string }[] => authors.map((a) => ({ at: '', author: a, body: '' }))
  it('默认展开：最后一条 + 待回答的提问，其余中间折叠', () => {
    // 0 架构师提问 1 用户 2 worker 提问 3 用户 4 worker 提问（最后）
    const e = es(['a', 'user', 'w', 'user', 'w'])
    expect([...defaultExpanded(e, 'needs-user')]).toEqual([4])
    // 待回答的提问不在末尾：末尾是用户的回复，提问在 index 2
    const e2 = es(['a', 'user', 'w', 'user'])
    expect([...defaultExpanded(e2, 'needs-user')].sort()).toEqual([2, 3])
    expect([...defaultExpanded(e2, 'discussing')]).toEqual([3])
  })
  it('单条记录：展开，不折叠；无记录：空集合', () => {
    expect([...defaultExpanded(es(['a']), 'needs-user')]).toEqual([0])
    expect(defaultExpanded([], 'needs-user').size).toBe(0)
  })
  it('手动切换优先于默认；新回复到来后新的最后一条自动展开', () => {
    const before = defaultExpanded(es(['a', 'user', 'w']), 'discussing') // {2}
    const ov = new Map<number, boolean>([[0, true]])
    expect(isEntryExpanded(0, before, ov)).toBe(true)
    expect(isEntryExpanded(1, before, ov)).toBe(false)
    expect(isEntryExpanded(2, before, ov)).toBe(true)
    ov.set(2, false)
    expect(isEntryExpanded(2, before, ov)).toBe(false)
    const after = defaultExpanded(es(['a', 'user', 'w', 'user']), 'discussing') // {3}
    expect(isEntryExpanded(3, after, new Map())).toBe(true)
  })
  it('全部展开 / 全部折叠', () => {
    const d = defaultExpanded(es(['a', 'b', 'c']), 'discussing')
    const open = setAllOverrides(3, true)
    const shut = setAllOverrides(3, false)
    expect([0, 1, 2].every((i) => isEntryExpanded(i, d, open))).toBe(true)
    expect([0, 1, 2].every((i) => !isEntryExpanded(i, d, shut))).toBe(true)
  })
  it('previewText：去 markdown、压成一行、截断', () => {
    expect(previewText('## 标题\n- **加粗** 与 `code` 与 [链接](http://x)\n\n```\nignored\n```\n尾')).toBe('标题 加粗 与 code 与 链接 尾')
    expect(previewText('x'.repeat(100), 10)).toBe(`${'x'.repeat(10)}…`)
    expect(previewText('')).toBe('')
  })
})

describe('正文修改相关（TK-131）', () => {
  it('splitDiscussionBody：问题与讨论记录区分开，记录区原文保留；代码块里的标题不算；没有标题返回 null', () => {
    const b = body('问题\n\n```\n## 讨论记录\n```\n结尾', entry('2026-11-17 10:00', 'a', '留言'))
    const r = splitDiscussionBody(b)
    expect(r?.question).toBe('问题\n\n```\n## 讨论记录\n```\n结尾')
    expect(r?.log.startsWith('## 讨论记录\n')).toBe(true)
    expect(r?.log).toContain('### 2026-11-17 10:00 · a')
    expect(splitDiscussionBody('没有标题')).toBeNull()
  })

  it('questionEditedText / editedVersionOf 互逆；普通留言不是修改说明', () => {
    expect(questionEditedText(3, ' 子问题已解决 ')).toBe('已更新正文（v3）：子问题已解决')
    expect(editedVersionOf(questionEditedText(3, 'x'))).toBe(3)
    expect(editedVersionOf('我觉得已更新正文（v2）：')).toBeUndefined()
    expect(editedVersionOf('已更新主题（v4）：旧留言')).toBe(4) // 改名前写入的旧留言仍能识别
    expect(editedVersionOf('已修改问题陈述（v2）：旧留言')).toBe(2) // D-73 前写入的旧留言仍能识别
  })

  it('lineDiff：新增 / 删除 / 不变，按行', () => {
    expect(lineDiff('a\nb\nc', 'a\nc\nd')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'del', text: 'b' },
      { kind: 'same', text: 'c' },
      { kind: 'add', text: 'd' }
    ])
    expect(lineDiff('x', 'x').every((l) => l.kind === 'same')).toBe(true)
    expect(lineDiff('', 'new').map((l) => l.kind)).toEqual(['del', 'add']) // 空串按一个空行：空行被替换
  })
})

describe('正文修改记录（TK-297）', () => {
  const h = (version: number, question: string, reason = `原因${version}`) => ({ version, editedAt: '2026-11-24T02:05:00.000Z', editedBy: 'p-architect', reason, question })

  it('questionRevisions：每次修改的前后两版——「修改后」是下一个历史版本，最后一次是当前版本', () => {
    const r = questionRevisions([h(2, 'B'), h(1, 'A')], 'C')
    expect(r.map((x) => [x.n, x.before, x.after, x.reason])).toEqual([
      [1, 'A', 'B', '原因1'],
      [2, 'B', 'C', '原因2']
    ])
  })
  it('questionRevisions：没有历史（未修改 / 未加载）返回空；只有一次修改时 after 是当前版本', () => {
    expect(questionRevisions([], 'X')).toEqual([])
    expect(questionRevisions([h(1, 'A')], 'B')).toMatchObject([{ n: 1, before: 'A', after: 'B' }])
  })
  it('questionEditedReason：取出留言里的原因；其他留言返回 undefined', () => {
    expect(questionEditedReason(questionEditedText(3, '  子问题 2 已解决 '))).toBe('子问题 2 已解决')
    expect(questionEditedReason('普通留言')).toBeUndefined()
  })
  it('shortTime：本地 MM-DD HH:mm；非法时间原样返回', () => {
    expect(shortTime('2026-11-24T02:05:00.000Z')).toMatch(/^11-2[34] \d{2}:05$/)
    expect(shortTime('not-a-date')).toBe('not-a-date')
  })
  it('wordDiff：词级差异，中文逐字、英文按词；拼接还原新旧文本', () => {
    const parts = wordDiff('子问题 2 未解决', '子问题 2 已解决')
    expect(parts.filter((p) => p.kind === 'del').map((p) => p.text)).toEqual(['未'])
    expect(parts.filter((p) => p.kind === 'add').map((p) => p.text)).toEqual(['已'])
    expect(parts.filter((p) => p.kind !== 'add').map((p) => p.text).join('')).toBe('子问题 2 未解决')
    expect(parts.filter((p) => p.kind !== 'del').map((p) => p.text).join('')).toBe('子问题 2 已解决')
    expect(wordDiff('same', 'same')).toEqual([{ kind: 'same', text: 'same' }])
  })
  it('diffRows：整行新增 / 删除、同一行改了几个词配成 mod；相差太大的两行不配对', () => {
    const rows = diffRows('标题\n1. 方案 A 可行吗\n删掉这行', '标题\n1. 方案 B 可行吗\n新增这行')
    expect(rows.map((r) => r.kind)).toEqual(['same', 'mod', 'mod'])
    expect(rows[1]).toMatchObject({ kind: 'mod' })
    expect(diffRows('完全不同的一行内容', 'xyz').map((r) => r.kind)).toEqual(['del', 'add'])
    expect(diffRows('a\nb', 'a\nb\nc').map((r) => r.kind)).toEqual(['same', 'same', 'add'])
    expect(diffRows('a\nb\nc', 'a\nc').map((r) => r.kind)).toEqual(['same', 'del', 'same'])
  })
  it('diffRows：没有改动全是 same；空串边界不报错', () => {
    expect(diffRows('x\ny', 'x\ny').every((r) => r.kind === 'same')).toBe(true)
    expect(diffRows('', '').map((r) => r.kind)).toEqual(['same'])
  })
})
