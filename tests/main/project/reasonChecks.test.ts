import { describe, expect, it } from 'vitest'
import { planBlockedReconcile } from '@flagship/board-core'
import { planReasonChecks, REASON_ASKED, REASON_STALE_MS } from '../../../src/main/project/reasonChecks'
import { onlyWaitsForRequest } from '../../../src/shared/resources'
import type { Task } from '../../../src/shared/types'

const AT = Date.parse('2026-01-01T00:00:00.000Z')
const task = (id: string, o: Partial<Task>): Task => ({ id, title: id, status: 'blocked', priority: 'P2', createdBy: 'architect', createdAt: new Date(AT).toISOString(), updatedAt: new Date(AT).toISOString(), body: '', ...o })
const dep = task('TK-1', { status: 'merged' })
const settled = [{ id: 'D-1', status: 'settled' as const }]
const due = (t: Task, now = AT, discussions: Parameters<typeof planReasonChecks>[1] = settled, ready = true): string[] => planReasonChecks([dep, t], discussions, now, () => ready).map((c) => c.why)

describe('说明与还要等的事（D-150）', () => {
  it('只有说明：条件满足后自动恢复，说明记进进展', () => {
    const t = task('TK-2', { dependsOn: ['TK-1'], blockedOn: { note: '等接口定下来' } })
    expect(planBlockedReconcile([dep, t], [])).toEqual([{ id: 'TK-2', to: 'todo', note: expect.stringContaining('挂起时的说明：等接口定下来') }])
    expect(due(t)).toEqual([])
  })

  it('有 reason：不自动恢复，条件都满足时请核对一次', () => {
    const t = task('TK-2', { dependsOn: ['TK-1'], blockedOn: { discussions: ['D-1'], reason: '等对方发版' } })
    expect(planBlockedReconcile([dep, t], settled).map((a) => a.to)).toEqual(['note'])
    expect(due(t)).toEqual(['satisfied'])
    expect(due(t, AT, settled, false)).toEqual([])
    // 通知过的记号存在任务里，重启后不再通知
    expect(due({ ...t, blockedOn: { ...t.blockedOn, noted: [REASON_ASKED] } })).toEqual([])
  })

  it('讨论关闭、依赖取消时不按「已满足」通知', () => {
    expect(due(task('TK-2', { blockedOn: { discussions: ['D-1'], reason: 'x' } }), AT, [{ id: 'D-1', status: 'closed' }])).toEqual([])
    const t = task('TK-3', { dependsOn: ['TK-9'], blockedOn: { reason: 'x' } })
    expect(planReasonChecks([task('TK-9', { status: 'cancelled' }), t], [], AT, () => true)).toEqual([])
  })

  it('只有 reason（含旧数据）：3 天没变化提醒，之后每 3 天最多一次；app 写的资源原因不提醒', () => {
    const t = task('TK-2', { blockedOn: { reason: '等用户拍板' } })
    expect(planBlockedReconcile([t], [])).toEqual([])
    expect(due(t, AT + REASON_STALE_MS - 1)).toEqual([])
    expect(due(t, AT + REASON_STALE_MS)).toEqual(['stale'])
    const checked = { ...t, blockedOn: { ...t.blockedOn, checkedAt: new Date(AT + REASON_STALE_MS).toISOString() } }
    expect(due(checked, AT + 2 * REASON_STALE_MS - 1)).toEqual([])
    expect(due(checked, AT + 2 * REASON_STALE_MS)).toEqual(['stale'])
  })

  it('原因里还写着别的事时，授予独占不自动开工', () => {
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['XR-1'] } }, 'XR-1', true)).toBe(true)
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['XR-1'], reason: '等 XR-1' } }, 'XR-1', true)).toBe(true)
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['XR-1'], reason: '还要等数据' } }, 'XR-1', true)).toBe(false)
  })
})
