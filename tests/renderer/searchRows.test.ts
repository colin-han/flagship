import { describe, expect, it } from 'vitest'
import type { SearchGroup, SearchHit } from '../../src/shared/search'
import { actionOf, moveHighlight, rowsOfGroups, rowsOfRecent, selectable, shiftTab } from '../../src/renderer/components/searchRows'

const hit = (kind: SearchHit['doc']['kind'], key: string, two = false): SearchHit => ({
  doc: {
    kind,
    key,
    label: key,
    done: false,
    meta: [],
    actions: two
      ? [
          { type: 'terminal', label: '打开终端', target: key },
          { type: 'detail', label: '打开设置', target: `session:${key}` }
        ]
      : [{ type: 'detail', label: '打开详情', target: key }]
  },
  tier: 'id'
})

describe('searchRows（TK-320）', () => {
  const groups: SearchGroup[] = [
    { kind: 'task', hits: [hit('task', 'TK-1'), hit('task', 'TK-2')], total: 9 },
    { kind: 'agent', hits: [hit('agent', 'w1', true)], total: 1 }
  ]
  it('「全部」：分组标题、agent 两行（终端在上）、截断时有「更多（N）」', () => {
    const rows = rowsOfGroups(groups, true)
    expect(rows.map((r) => (r.type === 'hit' ? `${r.hit.doc.key}:${r.action.type}` : r.type === 'more' ? `more:${r.count}` : r.label))).toEqual([
      '任务（9）',
      'TK-1:detail',
      'TK-2:detail',
      'more:9',
      'agent（1）',
      'w1:terminal',
      'w1:detail'
    ])
  })
  it('单类型页签：无标题与更多', () => {
    expect(rowsOfGroups(groups, false).every((r) => r.type === 'hit')).toBe(true)
  })
  it('最近访问按页签过滤', () => {
    const recent = [hit('task', 'TK-1'), hit('agent', 'w1', true)]
    expect(rowsOfRecent(recent, 'all')).toHaveLength(3)
    expect(rowsOfRecent(recent, 'task')).toHaveLength(1)
  })
  it('上下移动跳过标题并循环', () => {
    const rows = rowsOfGroups(groups, true)
    const sel = selectable(rows)
    expect(sel[0]).toBe(1)
    expect(moveHighlight(rows, 1, -1)).toBe(sel[sel.length - 1])
    expect(moveHighlight(rows, 3, 1)).toBe(5)
    expect(moveHighlight([], 0, 1)).toBe(-1)
  })
  it('↩ 执行高亮行，⇧↩ 执行第二个动作（设置）；更多切页签', () => {
    const rows = rowsOfGroups(groups, true)
    expect(actionOf(rows[5], false)).toEqual({ action: { type: 'terminal', label: '打开终端', target: 'w1' } })
    expect(actionOf(rows[5], true)).toEqual({ action: { type: 'detail', label: '打开设置', target: 'session:w1' } })
    expect(actionOf(rows[1], true)).toEqual({ action: { type: 'detail', label: '打开详情', target: 'TK-1' } })
    expect(actionOf(rows[3], false)).toEqual({ more: 'task' })
    expect(actionOf(rows[0], false)).toBeUndefined()
  })
  it('⌘←/⌘→ 循环切页签', () => {
    expect(shiftTab('all', 1)).toBe('task')
    expect(shiftTab('all', -1)).toBe('artifact')
  })
})
