import { describe, expect, it } from 'vitest'
import type { Task, TaskStatus } from '@shared/types'
import { showsRejection } from '../../src/renderer/rejectionLogic'

const t = (status: TaskStatus, withRejection: boolean): Task => ({
  id: 'TK-1',
  title: 't',
  status,
  priority: 'P1',
  createdBy: 'x',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  body: '',
  ...(withRejection ? { lastRejection: { reason: 'checks_failed' as const, at: '2026-01-01T00:00:00Z', checkOutput: 'boom' } } : {})
})

describe('showsRejection', () => {
  it('被打回或负责人正在处理时显示', () => {
    expect(showsRejection(t('rejected', true))).toBe(true)
    expect(showsRejection(t('in_progress', true))).toBe(true)
  })
  it('没有打回记录，或已重新提交 / 已合并时不显示', () => {
    expect(showsRejection(t('rejected', false))).toBe(false)
    expect(showsRejection(t('review', true))).toBe(false)
    expect(showsRejection(t('merged', true))).toBe(false)
  })
})
