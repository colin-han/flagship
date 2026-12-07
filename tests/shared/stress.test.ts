import { describe, expect, it } from 'vitest'
import type { Task } from '../../src/shared/types'
import { stressCleared, stressGate, stressGateText, stressMarkerContent } from '../../src/shared/stress'

const mk = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({
  id,
  title: `title-${id}`,
  status,
  priority: 'P1',
  createdBy: 'x',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  body: '',
  ...extra
})

describe('压力段门槛（TK-438）', () => {
  it('待跑按进入清单的时间排序；修复任务收尾（merged / released / done / cancelled）后不再算', () => {
    const tasks = [
      mk('TK-2', 'merged', { stressPending: { at: '2026-12-01T02:00:00Z' } }),
      mk('TK-1', 'merged', { stressPending: { commit: 'abcdef123', at: '2026-12-01T01:00:00Z' } }),
      mk('TK-3', 'in_progress', { stressFix: { run: 1, failedTests: ['a', 'b'] } }),
      mk('TK-4', 'merged', { stressFix: { run: 1, failedTests: ['c'] } }),
      mk('TK-5', 'cancelled', { stressFix: { run: 2, failedTests: ['d'] } })
    ]
    const g = stressGate(tasks)
    expect(g.pending.map((t) => t.id)).toEqual(['TK-1', 'TK-2'])
    expect(g.fixes.map((t) => t.id)).toEqual(['TK-3'])
    expect(stressCleared(g)).toBe(false)
    expect(stressGateText(g)).toBe('压力段未清零：待跑 TK-1、TK-2；修复中 TK-3')
    expect(stressMarkerContent(g)).toBe('pending\tTK-1\t合并提交 abcdef1：title-TK-1\npending\tTK-2\t已合并：title-TK-2\nfix\tTK-3\ttitle-TK-3（a; b）\n')
  })

  it('都为空：已清零，没有文字、不写标记', () => {
    const g = stressGate([mk('TK-1', 'merged', { stressCheck: true })])
    expect(stressCleared(g)).toBe(true)
    expect(stressGateText(g)).toBeUndefined()
    expect(stressMarkerContent(g)).toBeUndefined()
  })
})
