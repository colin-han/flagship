import { describe, expect, it } from 'vitest'
import { dependencyLabel, dependencyState, validateDependsOn } from '../../src/shared/dependencies'
import type { TaskStatus } from '../../src/shared/types'

const t = (id: string, status: TaskStatus, dependsOn?: string[]): { id: string; status: TaskStatus; dependsOn?: string[] } => ({ id, status, ...(dependsOn ? { dependsOn } : {}) })

describe('dependencyState', () => {
  it('merged / released / done 算满足；todo / in_progress / review 未满足；cancelled 阻塞；不存在算未满足', () => {
    const all = [t('TK-1', 'merged'), t('TK-2', 'released'), t('TK-3', 'done'), t('TK-4', 'in_progress'), t('TK-5', 'cancelled'), t('TK-6', 'review')]
    expect(dependencyState({ dependsOn: ['TK-1', 'TK-2', 'TK-3'] }, all)).toMatchObject({ satisfied: true, unmet: [], cancelled: [] })
    expect(dependencyState({ dependsOn: ['TK-1', 'TK-4', 'TK-6'] }, all)).toMatchObject({ satisfied: false, unmet: ['TK-4', 'TK-6'] })
    expect(dependencyState({ dependsOn: ['TK-5', 'TK-1'] }, all)).toMatchObject({ satisfied: false, cancelled: ['TK-5'], unmet: [] })
    expect(dependencyState({ dependsOn: ['TK-99'] }, all).unmet).toEqual(['TK-99'])
    expect(dependencyState({}, all).satisfied).toBe(true)
  })

  it('label：没有依赖为 undefined；显示未满足 / 已满足 / 已阻塞', () => {
    const all = [t('TK-1', 'merged'), t('TK-2', 'todo'), t('TK-3', 'cancelled')]
    expect(dependencyLabel({}, all)).toBeUndefined()
    expect(dependencyLabel({ dependsOn: ['TK-1'] }, all)).toBe('⛓ 依赖 TK-1（已满足）')
    expect(dependencyLabel({ dependsOn: ['TK-1', 'TK-2'] }, all)).toBe('⛓ 依赖 TK-1, TK-2（未满足：等待 TK-2）')
    expect(dependencyLabel({ dependsOn: ['TK-3'] }, all)).toContain('已阻塞：TK-3 已取消')
  })
})

describe('validateDependsOn', () => {
  const all = [t('TK-1', 'todo'), t('TK-2', 'todo', ['TK-1']), t('TK-3', 'todo', ['TK-2'])]
  it('去重；不存在 / 自依赖 / 循环（直接与间接）报错', () => {
    expect(validateDependsOn('TK-4', ['TK-1', 'TK-1', ' TK-2 '], all)).toEqual(['TK-1', 'TK-2'])
    expect(validateDependsOn(undefined, ['TK-3'], all)).toEqual(['TK-3'])
    expect(() => validateDependsOn('TK-1', ['TK-1'], all)).toThrow('不能依赖自己')
    expect(() => validateDependsOn('TK-1', ['TK-9'], all)).toThrow('TK-9 不存在')
    expect(() => validateDependsOn('TK-1', ['TK-2'], all)).toThrow('循环')
    expect(() => validateDependsOn('TK-1', ['TK-3'], all)).toThrow('循环')
    expect(validateDependsOn('TK-1', [], all)).toEqual([])
  })
})
