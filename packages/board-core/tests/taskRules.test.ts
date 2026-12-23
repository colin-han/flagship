import { describe, expect, it } from 'vitest'
import { assertBlockedCondition, assertTransition, InvalidTransitionError, normalizeTargetDate, parseNotBefore, requireReleaseReason, slugify, waitingText } from '../src'

describe('任务状态迁移规则', () => {
  it('迁移表外的迁移抛 InvalidTransitionError；状态不变不校验', () => {
    expect(() => assertTransition({ id: 'TK-1', status: 'todo' }, 'merged')).toThrow(InvalidTransitionError)
    expect(() => assertTransition({ id: 'TK-1', status: 'released' }, 'todo')).toThrow('不能从状态 released 迁移到 todo')
    expect(() => assertTransition({ id: 'TK-1', status: 'done' }, 'done')).not.toThrow()
    expect(() => assertTransition({ id: 'TK-1', status: 'in_progress' }, 'review')).not.toThrow()
  })

  it('进入过 review 的任务不能直接标 done', () => {
    expect(() => assertTransition({ id: 'TK-1', status: 'in_progress', reviewed: true }, 'done')).toThrow('不能直接标为 done')
    expect(() => assertTransition({ id: 'TK-1', status: 'in_progress' }, 'done')).not.toThrow()
  })

  it('挂起至少一项等待条件；释放必须附原因', () => {
    expect(() => assertBlockedCondition('TK-1', [], {})).toThrow('必须说明等什么')
    expect(() => assertBlockedCondition('TK-1', ['TK-2'], {})).not.toThrow()
    expect(() => assertBlockedCondition('TK-1', [], { discussions: ['D-1'] })).not.toThrow()
    expect(() => assertBlockedCondition('TK-1', [], { reason: '等环境' })).not.toThrow()
    expect(() => requireReleaseReason('TK-1', '  ')).toThrow('必须附原因')
    expect(requireReleaseReason('TK-1', ' 用户要求暂停 ')).toBe('用户要求暂停')
  })
})

describe('字段规范化', () => {
  it('notBefore：空串清除、合法时间规范为 ISO、非法抛错', () => {
    expect(parseNotBefore('')).toBeUndefined()
    expect(parseNotBefore('2026-01-02T03:04:05Z')).toBe('2026-01-02T03:04:05.000Z')
    expect(() => parseNotBefore('明天')).toThrow('不是合法的 ISO 时间')
  })

  it('目标日期必须是 YYYY-MM-DD', () => {
    expect(normalizeTargetDate(' 2026-03-01 ')).toBe('2026-03-01')
    expect(() => normalizeTargetDate('2026/03/01')).toThrow('YYYY-MM-DD')
  })

  it('slug 与等待条件文案', () => {
    expect(slugify('Fix the Bug')).toBe('fix-the-bug')
    expect(slugify('中文')).toBe('item')
    expect(waitingText({ dependsOn: ['TK-2'], blockedOn: { discussions: ['D-3'], reason: '等环境' } })).toBe('任务 TK-2；讨论 D-3；等环境')
    expect(waitingText({ blockedOn: { resources: ['XR-2'] } })).toBe('独占申请 XR-2')
    expect(waitingText({ blockedOn: { resources: ['XR-2', 'MX-1'] } })).toBe('独占申请 XR-2；互斥资源 MX-1')
    expect(waitingText({ dependsOn: ['TK-2', 'TK-4'] }, { tasks: [{ id: 'TK-2', status: 'merged' }, { id: 'TK-4', status: 'todo' }], discussions: [] })).toBe('任务 TK-4')
  })
})
