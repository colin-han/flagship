import { describe, expect, it } from 'vitest'
import { matchByName, toStrayInfo } from '../../../src/main/session/strays'
import type { AgentListEntry } from '../../../src/shared/types'

const e = (id: string, name: string, extra: Partial<AgentListEntry> = {}): AgentListEntry => ({ id, sessionId: `s-${id}`, name, cwd: '/wt/w1', kind: 'background', pid: 1, status: 'idle', ...extra })

describe('matchByName：受管会话与游离会话', () => {
  it('没有同名存活会话：没有受管、没有游离', () => {
    expect(matchByName([e('1', 'p-triage')], 'p-worker-1', [])).toEqual({ strays: [] })
  })

  it('只有一个同名会话：就是受管会话（沿用关联同名存活会话的行为），不是游离', () => {
    const a = e('old', 'p-worker-1')
    expect(matchByName([a], 'p-worker-1', ['recorded'])).toEqual({ managed: a, strays: [] })
  })

  it('同名不同 id：id 等于记录的 bgId 的是受管，其余为游离（与列表顺序无关）', () => {
    const managed = e('13bfa854', 'p-worker-1')
    const stray = e('69ff2f5b', 'p-worker-1')
    expect(matchByName([stray, managed], 'p-worker-1', [undefined, '13bfa854'])).toEqual({ managed, strays: [stray] })
    expect(matchByName([managed, stray], 'p-worker-1', ['13bfa854'])).toEqual({ managed, strays: [stray] })
  })

  it('内存里的 bgId 也算已知 id；多个游离会话都列出', () => {
    const a = e('a', 'p-w'), b = e('b', 'p-w'), c = e('c', 'p-w')
    const r = matchByName([a, b, c], 'p-w', ['b', 'zzz'])
    expect(r.managed).toBe(b)
    expect(r.strays).toEqual([a, c])
  })

  it('都不匹配已知 id 时取第一个作为受管，其余为游离', () => {
    const a = e('a', 'p-w'), b = e('b', 'p-w')
    expect(matchByName([a, b], 'p-w', ['gone'])).toEqual({ managed: a, strays: [b] })
  })

  it('非本项目的同名（名字不同）和交互会话不算', () => {
    const other = e('x', 'other-worker-1')
    const interactive = e('i', 'p-worker-1', { kind: 'interactive' })
    expect(matchByName([other, interactive], 'p-worker-1', [])).toEqual({ strays: [] })
    const managed = e('m', 'p-worker-1')
    expect(matchByName([managed, interactive, other], 'p-worker-1', ['m'])).toEqual({ managed, strays: [] })
  })

  it('toStrayInfo：id、cwd、状态与启动时间（有才带）', () => {
    expect(toStrayInfo(e('x', 'n', { startedAt: 123 }))).toEqual({ id: 'x', cwd: '/wt/w1', status: 'idle', startedAt: 123 })
    expect(toStrayInfo(e('y', 'n', { status: undefined }))).toEqual({ id: 'y', cwd: '/wt/w1' })
  })
})
