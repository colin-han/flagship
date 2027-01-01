import { describe, expect, it } from 'vitest'
import { assertAcceptsSubtask, dependencyState, isPhaseComplete, parentStepOf, planParentReconcile, readyToVerify, validateDependsOn, type BoardTask } from '../src'

const t = (id: string, status: BoardTask['status'], o: Partial<BoardTask> = {}): BoardTask => ({ id, status, title: id, priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', ...o })
const main = (status: BoardTask['status'], o: Partial<NonNullable<BoardTask['main']>> = {}): BoardTask => t('TK-1', status, { main: { tentative: false, ...o } })
const sub = (id: string, status: BoardTask['status'], o: Partial<BoardTask> = {}): BoardTask => t(id, status, { parentId: 'TK-1', ...o })

describe('父任务所处的步骤', () => {
  it('由子任务和父任务的状态推算；取消的子任务不算，全部取消不能验收', () => {
    const done = [sub('TK-2', 'merged'), sub('TK-3', 'cancelled')]
    expect(parentStepOf(main('todo'), [])).toBe('subtasks')
    expect(parentStepOf(main('todo'), [...done, sub('TK-4', 'in_progress')])).toBe('subtasks')
    expect(readyToVerify('TK-1', [sub('TK-3', 'cancelled')])).toBe(false)
    expect(parentStepOf(main('todo'), done)).toBe('verify')
    expect(parentStepOf(main('in_progress'), done)).toBe('verifying')
    expect(parentStepOf(main('review'), done)).toBe('landing')
    expect(parentStepOf(main('review', { tentative: true }), done)).toBe('confirm')
    expect(parentStepOf(main('review', { tentative: true, confirmed: { at: '', discussion: 'D-1' } }), done)).toBe('landing')
    expect(parentStepOf(main('merged'), done)).toBe('merged')
    expect(parentStepOf(t('TK-9', 'todo'), done)).toBeUndefined()
  })
})

describe('依赖', () => {
  it('子任务合入父任务分支：只对同一父任务内算满足；父任务合回后对外也算', () => {
    const all = (s: BoardTask['status']): BoardTask[] => [main(s), sub('TK-2', 'merged')]
    expect(dependencyState(sub('TK-3', 'todo', { dependsOn: ['TK-2'] }), all('todo')).satisfied).toBe(true)
    expect(dependencyState(t('TK-9', 'todo', { dependsOn: ['TK-2'] }), all('todo')).satisfied).toBe(false)
    expect(dependencyState(t('TK-9', 'todo', { dependsOn: ['TK-2'] }), all('merged')).satisfied).toBe(true)
  })

  it('外面的任务只能依赖父任务；子任务可以依赖兄弟和外面的普通任务', () => {
    const all = [main('todo'), sub('TK-2', 'todo'), t('TK-5', 'todo')]
    expect(() => validateDependsOn(undefined, ['TK-2'], all)).toThrow('只能依赖父任务 TK-1')
    expect(validateDependsOn(undefined, ['TK-1'], all)).toEqual(['TK-1'])
    expect(validateDependsOn(undefined, ['TK-2', 'TK-5'], all, 'TK-1')).toEqual(['TK-2', 'TK-5'])
    expect(() => validateDependsOn(undefined, ['TK-1'], all, 'TK-1')).toThrow('自己的父任务')
  })

  it('经过父任务绕回来也算循环：父任务要等它的全部子任务', () => {
    const outside = t('TK-5', 'todo', { dependsOn: ['TK-1'] })
    expect(() => validateDependsOn(undefined, ['TK-5'], [main('todo'), outside], 'TK-1')).toThrow('循环')
    const child = sub('TK-2', 'todo', { dependsOn: ['TK-6'] })
    expect(() => validateDependsOn('TK-6', ['TK-1'], [main('todo'), child, t('TK-6', 'todo')])).toThrow('循环')
  })
})

describe('层级、连带取消与阶段', () => {
  it('只有一层；普通任务、已收尾和正在合回的父任务不能加子任务', () => {
    const all = [main('todo'), sub('TK-2', 'merged'), t('TK-5', 'todo')]
    expect(() => assertAcceptsSubtask('TK-1', all)).not.toThrow()
    expect(() => assertAcceptsSubtask('TK-2', all)).toThrow('不能再有子任务')
    expect(() => assertAcceptsSubtask('TK-5', all)).toThrow('不是父任务')
    expect(() => assertAcceptsSubtask('TK-1', [main('review'), sub('TK-2', 'merged')])).toThrow('正在合回')
    expect(() => assertAcceptsSubtask('TK-1', [main('merged')])).toThrow('已收尾')
  })

  it('父任务取消：没收尾的子任务一起取消；验收中多了子任务：退回等待；已处理过的不再动', () => {
    expect(planParentReconcile([main('cancelled'), sub('TK-2', 'merged'), sub('TK-3', 'in_progress')])).toMatchObject([{ id: 'TK-3', to: 'cancelled' }])
    expect(planParentReconcile([main('in_progress'), sub('TK-2', 'merged'), sub('TK-3', 'todo')])).toMatchObject([{ id: 'TK-1', to: 'todo' }])
    expect(planParentReconcile([main('todo'), sub('TK-3', 'todo')])).toEqual([])
  })

  it('子任务只合入了父任务分支：所属阶段不算完成', () => {
    const own = sub('TK-2', 'merged', { phase: 'P-1' })
    expect(isPhaseComplete('P-1', [main('todo'), own])).toBe(false)
    expect(isPhaseComplete('P-1', [main('merged'), own])).toBe(true)
  })
})
