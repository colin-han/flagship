import { describe, expect, it } from 'vitest'
import { planBlockedReconcile, waitingLabel, waitingStatus } from '../src'
import type { BoardTask as Task } from '../src'

const task = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task =>
  ({ id, title: id, status, priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', ...extra }) as Task

describe('planBlockedReconcile（TK-159）', () => {
  it('todo 且依赖未完成 → 自动挂起；依赖已完成 / 没有依赖的 todo 不动', () => {
    const tasks = [task('TK-1', 'in_progress'), task('TK-2', 'todo', { dependsOn: ['TK-1'] }), task('TK-3', 'todo'), task('TK-4', 'todo', { dependsOn: ['TK-5'] }), task('TK-5', 'merged')]
    expect(planBlockedReconcile(tasks, []).map((a) => [a.id, a.to])).toEqual([['TK-2', 'blocked']])
  })

  it('依赖已取消的 todo 不自动挂起；已挂起的任务依赖被取消也不自动解除', () => {
    const tasks = [task('TK-1', 'cancelled'), task('TK-2', 'todo', { dependsOn: ['TK-1'] }), task('TK-3', 'blocked', { dependsOn: ['TK-1'] })]
    expect(planBlockedReconcile(tasks, [])).toEqual([])
  })

  it('依赖合并 + 讨论定论两者都满足才解除；只满足一项不解除', () => {
    const b = task('TK-2', 'blocked', { dependsOn: ['TK-1'], blockedOn: { discussions: ['D-1'] } })
    expect(planBlockedReconcile([task('TK-1', 'merged'), b], [{ id: 'D-1', status: 'discussing' }]).map((a) => a.to)).toEqual(['note'])
    expect(planBlockedReconcile([task('TK-1', 'review'), b], [{ id: 'D-1', status: 'settled' }]).map((a) => a.to)).toEqual(['note'])
    const r = planBlockedReconcile([task('TK-1', 'merged'), b], [{ id: 'D-1', status: 'settled' }])
    expect(r).toEqual([{ id: 'TK-2', to: 'todo', note: '挂起解除：TK-1 已合并 / D-1 已定论' }])
  })

  it('只有讨论：定论后解除；讨论不存在视为未满足', () => {
    const b = task('TK-2', 'blocked', { blockedOn: { discussions: ['D-3'] } })
    expect(planBlockedReconcile([b], [])).toEqual([])
    expect(planBlockedReconcile([b], [{ id: 'D-3', status: 'settled' }]).map((a) => a.to)).toEqual(['todo'])
  })

  it('只有 reason：永不自动解除；没有任何条件（如依赖被清空）才解除', () => {
    expect(planBlockedReconcile([task('TK-2', 'blocked', { blockedOn: { reason: '等用户拍板' } })], [])).toEqual([])
    expect(planBlockedReconcile([task('TK-2', 'blocked')], []).map((a) => a.to)).toEqual(['todo'])
  })
})

describe('带原因的挂起（D-83 q3）', () => {
  it('讨论定论、依赖已合并，但带 reason：不解除，只追加一次"仍在等"说明', () => {
    const b = task('TK-2', 'blocked', { dependsOn: ['TK-1'], blockedOn: { discussions: ['D-1'], reason: '等外部结论' } })
    const tasks = [task('TK-1', 'merged'), b]
    const ds = [{ id: 'D-1', status: 'settled' as const }]
    expect(planBlockedReconcile(tasks, ds)).toEqual([{ id: 'TK-2', to: 'note', noted: ['reason'], note: '依赖 / 讨论已满足，仍在等：等外部结论' }])
    const noted = task('TK-2', 'blocked', { dependsOn: ['TK-1'], blockedOn: { discussions: ['D-1'], reason: '等外部结论', noted: ['TK-1', 'D-1', 'reason'] } })
    expect(planBlockedReconcile([task('TK-1', 'merged'), noted], ds)).toEqual([])
  })

  it('只有依赖、带 reason：依赖满足也不自动解除', () => {
    const b = task('TK-2', 'blocked', { dependsOn: ['TK-1'], blockedOn: { reason: '等用户拍板' } })
    expect(planBlockedReconcile([task('TK-1', 'merged'), b], []).map((a) => a.to)).toEqual(['note'])
  })

  it('不带 reason 的挂起满足后照常解除', () => {
    const b = task('TK-2', 'blocked', { dependsOn: ['TK-1'] })
    expect(planBlockedReconcile([task('TK-1', 'merged'), b], []).map((a) => a.to)).toEqual(['todo'])
  })
})

describe('部分满足（TK-283）', () => {
  const b = task('TK-2', 'blocked', { dependsOn: ['TK-1'], blockedOn: { discussions: ['D-1'] } })
  it('讨论定论、依赖未完成：保持 blocked，产生一条 note 动作且记录 noted', () => {
    const r = planBlockedReconcile([task('TK-1', 'in_progress'), b], [{ id: 'D-1', status: 'settled' }])
    expect(r).toEqual([{ id: 'TK-2', to: 'note', noted: ['D-1'], note: 'D-1 已定论；仍在等 TK-1' }])
  })
  it('已 noted 的条件不再重复记录；依赖满足同理', () => {
    const noted = task('TK-2', 'blocked', { dependsOn: ['TK-1'], blockedOn: { discussions: ['D-1'], noted: ['D-1'] } })
    expect(planBlockedReconcile([task('TK-1', 'in_progress'), noted], [{ id: 'D-1', status: 'settled' }])).toEqual([])
    const r = planBlockedReconcile([task('TK-1', 'merged'), b], [{ id: 'D-1', status: 'discussing' }])
    expect(r).toEqual([{ id: 'TK-2', to: 'note', noted: ['TK-1'], note: 'TK-1 已合并；仍在等 D-1' }])
  })
  it('只有 reason 时没有部分满足动作；waitingStatus / waitingLabel 只列未满足', () => {
    expect(planBlockedReconcile([task('TK-2', 'blocked', { blockedOn: { reason: 'x' } })], [])).toEqual([])
    const tasks = [task('TK-1', 'in_progress'), b]
    const ds = [{ id: 'D-1', status: 'settled' as const }]
    expect(waitingStatus(b, tasks, ds)).toEqual({ pendingTasks: ['TK-1'], doneTasks: [], pendingDiscussions: [], doneDiscussions: ['D-1'] })
    expect(waitingLabel(b, 40, { tasks, discussions: ds })).toBe('⛓ TK-1')
  })
})

describe('waitingLabel', () => {
  it('⛓ 前置任务、💬 讨论、原因摘要', () => {
    expect(waitingLabel(task('TK-1', 'blocked', { dependsOn: ['TK-2', 'TK-3'], blockedOn: { discussions: ['D-4'], reason: '等拍板' } }))).toBe('⛓ TK-2, TK-3；💬 D-4；等拍板')
    expect(waitingLabel(task('TK-1', 'blocked', { blockedOn: { reason: 'x'.repeat(50) } }), 10)).toBe(`${'x'.repeat(10)}…`)
  })
})

describe('等独占资源的挂起（TK-509）', () => {
  it('只等资源：不自动解除（由资源锁管理器授锁时解除）；依赖 / 讨论满足后也交给资源锁管理器，不追加提示', () => {
    expect(planBlockedReconcile([task('TK-2', 'blocked', { blockedOn: { resources: ['XR-1'] } })], [])).toEqual([])
    const b = task('TK-2', 'blocked', { dependsOn: ['TK-1'], blockedOn: { resources: ['XR-1'] } })
    expect(planBlockedReconcile([task('TK-1', 'merged'), b], [])).toEqual([])
  })

  it('依赖未满足时仍按部分满足处理；waitingLabel 显示 🔒 XR-n', () => {
    const b = task('TK-2', 'blocked', { blockedOn: { resources: ['XR-1'] } })
    expect(waitingLabel(b)).toBe('🔒 XR-1')
    expect(waitingLabel(b, 40, { tasks: [], discussions: [] })).toBe('🔒 XR-1')
  })
})
