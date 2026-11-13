import { describe, expect, it } from 'vitest'
import type { Discussion, Task } from '@shared/types'
import { isAttention, sortDiscussions, sortTasks } from '../../src/renderer/attention'

const disc = (id: string, status: Discussion['status'], updatedAt: string): Discussion => ({
  id,
  title: id,
  status,
  createdBy: 'x',
  subscribers: [],
  linkedDocs: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt,
  body: ''
})
const task = (id: string, status: Task['status'], priority: Task['priority'] = 'P1', createdAt = '2026-01-01T00:00:00Z'): Task => ({
  id,
  title: id,
  status,
  priority,
  createdBy: 'x',
  createdAt,
  updatedAt: createdAt,
  body: ''
})

describe('sortDiscussions', () => {
  it('puts needs-user first, then discussing, settled last; newest first within a group', () => {
    const out = sortDiscussions([
      disc('D-1', 'settled', '2026-01-05T00:00:00Z'),
      disc('D-2', 'discussing', '2026-01-02T00:00:00Z'),
      disc('D-3', 'needs-user', '2026-01-01T00:00:00Z'),
      disc('D-4', 'needs-user', '2026-01-03T00:00:00Z'),
      disc('D-5', 'discussing', '2026-01-04T00:00:00Z')
    ])
    expect(out.map((d) => d.id)).toEqual(['D-4', 'D-3', 'D-5', 'D-2', 'D-1'])
  })

  it('does not mutate the input', () => {
    const input = [disc('D-1', 'settled', '2026-01-01T00:00:00Z'), disc('D-2', 'needs-user', '2026-01-01T00:00:00Z')]
    sortDiscussions(input)
    expect(input.map((d) => d.id)).toEqual(['D-1', 'D-2'])
  })
})

describe('sortTasks', () => {
  it('puts rejected and review first and done last', () => {
    const out = sortTasks([
      task('TK-1', 'merged'),
      task('TK-2', 'todo', 'P0'),
      task('TK-3', 'review'),
      task('TK-4', 'in_progress'),
      task('TK-5', 'cancelled'),
      task('TK-6', 'rejected'),
      task('TK-7', 'claimed')
    ])
    expect(out.map((t) => t.id)).toEqual(['TK-3', 'TK-6', 'TK-4', 'TK-7', 'TK-2', 'TK-1', 'TK-5'])
  })

  it('orders by priority then creation time within a status', () => {
    const out = sortTasks([
      task('TK-1', 'todo', 'P2', '2026-01-01T00:00:00Z'),
      task('TK-2', 'todo', 'P0', '2026-01-03T00:00:00Z'),
      task('TK-3', 'todo', 'P0', '2026-01-02T00:00:00Z')
    ])
    expect(out.map((t) => t.id)).toEqual(['TK-3', 'TK-2', 'TK-1'])
  })
})

describe('isAttention', () => {
  it('flags needs-user discussions and rejected/review tasks only', () => {
    expect(isAttention(disc('D-1', 'needs-user', ''))).toBe(true)
    expect(isAttention(disc('D-1', 'discussing', ''))).toBe(false)
    expect(isAttention(task('TK-1', 'rejected'))).toBe(true)
    expect(isAttention(task('TK-1', 'review'))).toBe(true)
    expect(isAttention(task('TK-1', 'in_progress'))).toBe(false)
  })
})
