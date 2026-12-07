import { describe, expect, it } from 'vitest'
import { longRunBadge, mergingText, overloadText, topLine } from '../../src/renderer/loadLogic'

describe('loadLogic', () => {
  it('文案', () => {
    expect(overloadText({ load: 30.5, cores: 8, minutes: 12, top: [] })).toContain('load 30.5')
    expect(topLine({ pid: 5, cpu: 99, summary: 'yes' })).toBe('yes（pid 5，CPU 99%）')
    expect(mergingText({ taskId: 'TK-1', minutes: 3 })).toBe('合并进行中：TK-1（已 3 分钟）')
    expect(mergingText({ minutes: 0 })).toBe('合并进行中（已 0 分钟）')
    expect(mergingText({ kind: 'stress', taskId: 'TK-8', taskIds: ['TK-8', 'TK-9', 'TK-10'], minutes: 5 })).toBe('压力段：覆盖 TK-8 +2（已 5 分钟）')
    expect(mergingText({ kind: 'stress', taskId: 'TK-8', taskIds: ['TK-8'], minutes: 2 })).toBe('压力段：覆盖 TK-8（已 2 分钟）')
    expect(mergingText({ taskIds: ['TK-8'], minutes: 1 })).toBe('合并进行中（已 1 分钟）')
    const b = longRunBadge({ pid: 7, pgid: 7, summary: 'yarn test', command: 'yarn test --all', minutes: 20, cpu: 1, startedAt: 0 })
    expect(b.text).toBe('⏱ yarn test（20 分钟）')
    expect(b.title).toContain('yarn test --all')
  })
})
