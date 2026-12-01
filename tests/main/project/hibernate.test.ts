import { describe, expect, it } from 'vitest'
import { hibernateBlockers, type HibernateInput } from '../../../src/main/project/hibernate'
import { hibernateEnabled, hibernateIdleMin, isProjectHibernated } from '../../../src/shared/hibernate'
import type { SessionStatus, Task } from '../../../src/shared/types'

const NOW = Date.parse('2026-11-18T12:00:00Z')
const task = (id: string, o: Partial<Task> = {}): Task =>
  ({ id, title: `任务${id}`, status: 'todo', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', ...o }) as Task
const sessions = (status: SessionStatus = 'idle') => [
  { name: 'triage', status },
  { name: 'worker-1', status }
]
const base = (o: Partial<HibernateInput> = {}): HibernateInput => ({
  now: NOW,
  idleMin: 10,
  tasks: [task('TK-1', { status: 'merged' })],
  sessions: sessions(),
  pendingInjection: false,
  lastUserInputAt: () => undefined,
  interventionActive: () => false,
  busyOperations: [],
  answeredDiscussions: 0,
  ...o
})

describe('hibernateBlockers：每个条件都能否决休眠', () => {
  it('全部安静时没有阻止原因', () => {
    expect(hibernateBlockers(base())).toEqual([])
  })
  it.each(['in_progress', 'review', 'rejected'] as const)('有 %s 任务 → 阻止', (status) => {
    expect(hibernateBlockers(base({ tasks: [task('TK-2', { status })] })).join()).toContain('TK-2')
  })
  it('用户最近 idleMin 分钟在主入口发过消息 → 阻止；超过 idleMin 不再阻止（TK-353）', () => {
    expect(hibernateBlockers(base({ lastUserMessageAt: NOW - 9 * 60_000 })).join()).toContain('用户最近发过消息')
    expect(hibernateBlockers(base({ lastUserMessageAt: NOW - 10 * 60_000 }))).toEqual([])
    expect(hibernateBlockers(base())).toEqual([])
  })
  it('有当前可派的 todo → 阻止', () => {
    expect(hibernateBlockers(base({ tasks: [task('TK-3')] })).join()).toContain('可派出的 todo')
  })
  it('被 notBefore / 依赖挡住的 todo 不阻止', () => {
    const future = new Date(NOW + 3_600_000).toISOString()
    expect(hibernateBlockers(base({ tasks: [task('TK-3', { notBefore: future })] }))).toEqual([])
    expect(hibernateBlockers(base({ tasks: [task('TK-4', { dependsOn: ['TK-9'] }), task('TK-9', { status: 'in_progress' })] })).join()).not.toContain('TK-4')
  })
  it.each(['busy', 'starting', 'waiting', 'failed'] as const)('会话 %s → 阻止；idle / offline / dormant 不阻止', (status) => {
    expect(hibernateBlockers(base({ sessions: sessions(status) })).join()).toContain('会话未空闲')
  })
  it('idle / offline / dormant 都算安静', () => {
    for (const s of ['idle', 'offline', 'dormant'] as const) expect(hibernateBlockers(base({ sessions: sessions(s) }))).toEqual([])
  })
  it('有排队注入 → 阻止', () => {
    expect(hibernateBlockers(base({ pendingInjection: true })).join()).toContain('排队')
  })
  it('用户 idleMin 分钟内在终端键入 → 阻止；更早的不阻止', () => {
    expect(hibernateBlockers(base({ lastUserInputAt: (n) => (n === 'worker-1' ? NOW - 9 * 60_000 : undefined) })).join()).toContain('worker-1')
    expect(hibernateBlockers(base({ lastUserInputAt: () => NOW - 11 * 60_000 }))).toEqual([])
  })
  it('正在干预 → 阻止', () => {
    expect(hibernateBlockers(base({ interventionActive: (n) => n === 'triage' })).join()).toContain('triage')
  })
  it('发布 / 更新 / 登录进行中 → 阻止', () => {
    expect(hibernateBlockers(base({ busyOperations: ['正在发布'] }))).toEqual(['正在发布'])
  })
  it('有已回答待处理的讨论 → 阻止', () => {
    expect(hibernateBlockers(base({ answeredDiscussions: 2 })).join()).toContain('2 个')
  })
})

describe('共享设置辅助', () => {
  it('缺省开启 10 分钟；可关闭 / 自定义', () => {
    expect(hibernateEnabled(undefined)).toBe(true)
    expect(hibernateEnabled({ enabled: false })).toBe(false)
    expect(hibernateIdleMin(undefined)).toBe(10)
    expect(hibernateIdleMin({ idleMin: 30 })).toBe(30)
  })
  it('isProjectHibernated：有休眠且没有存活会话', () => {
    expect(isProjectHibernated([{ status: 'dormant' }, { status: 'offline' }])).toBe(true)
    expect(isProjectHibernated([{ status: 'dormant' }, { status: 'idle' }])).toBe(false)
    expect(isProjectHibernated([{ status: 'offline' }])).toBe(false)
    expect(isProjectHibernated([])).toBe(false)
  })
})
