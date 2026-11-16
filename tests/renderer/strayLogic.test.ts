import { describe, expect, it } from 'vitest'
import type { SessionRuntime } from '../../src/shared/types'
import { describeStray, strayGroups } from '../../src/renderer/strayLogic'

const s = (role: string, strays?: SessionRuntime['strays']): SessionRuntime => ({ name: `p-${role}`, role, model: 'm', cwd: '', status: 'idle', ...(strays ? { strays } : {}) })

describe('strayGroups：需要弹框的游离会话', () => {
  it('只列有未忽略游离会话的会话；全部被忽略的不再弹', () => {
    const groups = strayGroups([
      s('triage'),
      s('worker-1', [{ id: 'aaaaaaaa1111', cwd: '/wt' }, { id: 'bbbbbbbb2222', cwd: '/wt', ignored: true }]),
      s('worker-2', [{ id: 'cccccccc3333', cwd: '/wt', ignored: true }])
    ])
    expect(groups).toEqual([{ role: 'worker-1', name: 'p-worker-1', strays: [{ id: 'aaaaaaaa1111', cwd: '/wt' }] }])
  })
  it('没有游离会话为空', () => {
    expect(strayGroups([s('a'), s('b')])).toEqual([])
  })
})

describe('describeStray', () => {
  it('id 前 8 位、状态、启动时间与工作目录', () => {
    expect(describeStray({ id: '69ff2f5b1234', cwd: '/wt/w1', status: 'idle' })).toBe('69ff2f5b（idle），工作目录 /wt/w1')
    expect(describeStray({ id: '69ff2f5b1234', cwd: '/wt/w1', startedAt: '11-13 14:13' })).toBe('69ff2f5b，启动于 11-13 14:13，工作目录 /wt/w1')
    expect(describeStray({ id: 'abcdef012345', cwd: '/x', startedAt: Date.UTC(2026, 10, 13, 6, 13) })).toContain('启动于')
  })
})
