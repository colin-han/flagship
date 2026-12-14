import { describe, expect, it } from 'vitest'
import type { Task } from '@shared/types'
import { buildDispatchPatch, canEditDispatch, formOfDispatch, levelTiersText } from '../../src/renderer/taskDispatchLogic'

const task = (over: Partial<Task> = {}): Task => ({ id: 'TK-1', title: 't', status: 'todo', priority: 'P1', createdBy: 'x', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', body: '', ...over })

describe('任务详情的级别编辑（D-40）', () => {
  it('缺省按 3 级', () => {
    expect(formOfDispatch(task())).toEqual({ level: 3, stressCheck: false })
    expect(formOfDispatch(task({ level: 1, stressCheck: true }))).toEqual({ level: 1, stressCheck: true })
  })

  it('补丁只含变化项；没改动为空', () => {
    const t = task({ level: 5 })
    expect(buildDispatchPatch(t, formOfDispatch(t))).toEqual({})
    expect(buildDispatchPatch(t, { level: 2, stressCheck: false })).toEqual({ level: 2 })
    expect(buildDispatchPatch(t, { level: 5, stressCheck: true })).toEqual({ stressCheck: true })
    expect(buildDispatchPatch(task({ stressCheck: true }), { level: 3, stressCheck: false })).toEqual({ stressCheck: false })
    // 没声明过的任务改回默认值不产生补丁
    expect(buildDispatchPatch(task(), { level: 3, stressCheck: false })).toEqual({})
  })

  it('可接档位随级别变化', () => {
    expect(levelTiersText({ level: 1, stressCheck: false })).toBe('H 档')
    expect(levelTiersText({ level: 2, stressCheck: false })).toBe('H / M 档')
    expect(levelTiersText({ level: 3, stressCheck: false })).toBe('M 档')
    expect(levelTiersText({ level: 4, stressCheck: false })).toBe('M / L 档')
    expect(levelTiersText({ level: 5, stressCheck: false })).toBe('L 档')
  })

  it('已收尾的任务不能改', () => {
    expect(canEditDispatch(task({ status: 'todo' }))).toBe(true)
    expect(canEditDispatch(task({ status: 'in_progress' }))).toBe(true)
    expect(canEditDispatch(task({ status: 'merged' }))).toBe(false)
    expect(canEditDispatch(task({ status: 'cancelled' }))).toBe(false)
  })
})
