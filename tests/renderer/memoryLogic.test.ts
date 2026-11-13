import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '@shared/types'
import { describeUpdater, lastMemoryChange, MEMORY_MAX_BYTES, memoryBytes, memorySizeProblem } from '../../src/renderer/memoryLogic'

const ev = (seq: number, kind: EventKind, ref?: string): FlagshipEvent => ({ seq, ts: '', actor: 'a', kind, ref, text: kind })

describe('lastMemoryChange', () => {
  it('某角色最近一次 memory_updated 的事件编号；没有返回 0', () => {
    const events = [ev(1, 'memory_updated', 'worker-1'), ev(2, 'memory_updated', 'architect'), ev(3, 'task_created', 'TK-1'), ev(4, 'memory_updated', 'worker-1')]
    expect(lastMemoryChange(events, 'worker-1')).toBe(4)
    expect(lastMemoryChange(events, 'architect')).toBe(2)
    expect(lastMemoryChange(events, 'reviewer')).toBe(0)
  })
})

describe('describeUpdater', () => {
  it('用户显示为"用户"，会话名去掉项目前缀，带本地时间；从未修改返回 undefined', () => {
    expect(describeUpdater('user', '2026-02-01T12:00:00Z', 'flagship')).toMatch(/^用户 · /)
    expect(describeUpdater('flagship-worker-1', undefined, 'flagship')).toBe('worker-1')
    expect(describeUpdater('other-worker-1', 'garbage', 'flagship')).toBe('other-worker-1')
    expect(describeUpdater(undefined, undefined, 'flagship')).toBeUndefined()
  })
})

describe('memorySizeProblem', () => {
  it('超过 16KB（按字节）不提交', () => {
    expect(memorySizeProblem('x'.repeat(MEMORY_MAX_BYTES))).toBeUndefined()
    expect(memorySizeProblem('x'.repeat(MEMORY_MAX_BYTES + 1))).toContain('超过 16KB 上限')
    expect(memoryBytes('中')).toBe(3)
    expect(memorySizeProblem('中'.repeat(Math.floor(MEMORY_MAX_BYTES / 3) + 1))).toBeDefined()
  })
})
