import { describe, expect, it } from 'vitest'
import { applySessionPatch, unfinishedTasksOf, WORKER_ROLE_RE } from '../../../src/main/project/workers'
import type { Task, TaskStatus } from '../../../src/shared/types'

const task = (id: string, status: TaskStatus, assignee?: string): Task => ({
  id,
  title: id,
  status,
  priority: 'P1',
  createdBy: 'x',
  assignee,
  createdAt: '',
  updatedAt: '',
  body: ''
})

describe('WORKER_ROLE_RE', () => {
  it('只匹配 worker-N', () => {
    expect(WORKER_ROLE_RE.test('worker-1')).toBe(true)
    for (const r of ['worker-0', 'worker-', 'worker-01', 'reviewer', 'my-worker-1']) expect(WORKER_ROLE_RE.test(r)).toBe(false)
  })
})

describe('unfinishedTasksOf', () => {
  it('只统计该会话名下 in_progress / review / rejected 的任务', () => {
    const tasks = [
      task('TK-2', 'in_progress', 'p-worker-1'),
      task('TK-3', 'review', 'p-worker-1'),
      task('TK-4', 'rejected', 'p-worker-1'),
      task('TK-5', 'merged', 'p-worker-1'),
      task('TK-6', 'cancelled', 'p-worker-1'),
      task('TK-7', 'todo'),
      task('TK-8', 'in_progress', 'p-worker-2')
    ]
    expect(unfinishedTasksOf(tasks, 'p-worker-1').map((t) => t.id)).toEqual(['TK-2', 'TK-3', 'TK-4'])
  })
})

describe('applySessionPatch contextLimit（TK-95）', () => {
  const base = { role: 'worker-1', model: 'sonnet', cwd: 'worktree' as const, modelProvider: 'claude-official' }
  it('设置 / 清除（null）/ 不动，且不修改入参', () => {
    const withLimit = applySessionPatch(base, { contextLimit: 400_000 })
    expect(withLimit.contextLimit).toBe(400_000)
    expect(base).not.toHaveProperty('contextLimit')
    expect(applySessionPatch(withLimit, { model: 'opus' }).contextLimit).toBe(400_000)
    expect(applySessionPatch(withLimit, { contextLimit: null })).not.toHaveProperty('contextLimit')
  })
})
