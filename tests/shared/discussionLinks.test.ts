import { describe, expect, it } from 'vitest'
import {
  clipSyncText,
  conclusionOfHtml,
  conclusionOfMarkdown,
  isOpenTask,
  linkedDiscussionIds,
  normalizeDiscussionIds,
  replySyncNote,
  settledSyncNote,
  tasksLinkedTo
} from '../../src/shared/discussionLinks'

describe('讨论 ↔ 任务关联（TK-468）', () => {
  it('关联讨论 = discussions ∪ 挂起等待的讨论，去重', () => {
    expect(linkedDiscussionIds({ discussions: ['D-1', 'D-2'], blockedOn: { discussions: ['D-2', 'D-3'] } })).toEqual(['D-1', 'D-2', 'D-3'])
    expect(linkedDiscussionIds({})).toEqual([])
    const tasks = [
      { id: 'TK-1', discussions: ['D-1'] },
      { id: 'TK-2', blockedOn: { discussions: ['D-1'] } },
      { id: 'TK-3', discussions: ['D-2'] }
    ]
    expect(tasksLinkedTo('D-1', tasks).map((t) => t.id)).toEqual(['TK-1', 'TK-2'])
  })

  it('规范化：大小写、空白、去重；格式不对或不存在报错', () => {
    const known = new Set(['D-1', 'D-2'])
    expect(normalizeDiscussionIds([' d-1 ', 'D-1', 'D-2', ''], known)).toEqual(['D-1', 'D-2'])
    expect(() => normalizeDiscussionIds(['TK-1'], known)).toThrow('格式应为 D-n')
    expect(() => normalizeDiscussionIds(['D-3'], known)).toThrow('D-3 不存在')
  })

  it('未收尾状态', () => {
    expect(['todo', 'in_progress', 'review', 'rejected', 'blocked'].every((s) => isOpenTask(s as never))).toBe(true)
    expect(['merged', 'released', 'done', 'cancelled'].some((s) => isOpenTask(s as never))).toBe(false)
  })
})

describe('结论段（TK-468）', () => {
  it('md：取 `## 结论` 到下一个一 / 二级标题；三级标题属于结论；代码块里的标题不算；空段视为没有', () => {
    expect(conclusionOfMarkdown('背景\n\n## 结论\n\n- A\n\n### 细节\nx\n\n## 附录\ny')).toBe('- A\n\n### 细节\nx')
    expect(conclusionOfMarkdown('背景\n```\n## 结论\n假的\n```\n')).toBeUndefined()
    expect(conclusionOfMarkdown('背景\n\n## 结论\n\n## 附录\nx')).toBeUndefined()
    expect(conclusionOfMarkdown('背景')).toBeUndefined()
    expect(conclusionOfMarkdown('## 结论  \n采用 B')).toBe('采用 B')
  })

  it('html：<h2>结论</h2> 之后到下一个 h1 / h2，去标签、解码常见实体', () => {
    expect(conclusionOfHtml('<h2 id="c">结论</h2><p>用 A &amp; B</p><ul><li>一</li></ul><h2>附录</h2><p>x</p>')).toBe('用 A & B\n- 一')
    expect(conclusionOfHtml('<h2>结论</h2>  <script>x()</script>')).toBeUndefined()
    expect(conclusionOfHtml('<p>没有</p>')).toBeUndefined()
  })

  it('同步文案：过长截断并指向讨论；多行原文缩进成引用留在同一列表项', () => {
    expect(clipSyncText('a'.repeat(10), 'D-1', 5)).toBe('aaaaa…（已截断，全文见 D-1）')
    expect(replySyncNote({ id: 'D-1' }, '一\n\n二')).toBe('用户在 D-1 回复：\n  > 一\n  >\n  > 二')
    expect(settledSyncNote({ id: 'D-1' }, '采用 A')).toBe('D-1 已定论，结论：\n  > 采用 A')
    expect(settledSyncNote({ id: 'D-1' }, undefined)).toContain('没有「结论」段')
  })
})
