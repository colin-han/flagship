import { describe, expect, it } from 'vitest'
import type { Task } from '@shared/types'
import { buildDispatchPatch, canEditDispatch, fastLaneText, formOfDispatch, minTierText } from '../../src/renderer/taskDispatchLogic'

const task = (over: Partial<Task> = {}): Task => ({ id: 'TK-1', title: 't', status: 'todo', priority: 'P1', createdBy: 'x', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', body: '', ...over })

describe('任务详情的派单要求编辑（D-32 / TK-204）', () => {
  it('缺省按 中 · 明确 · 非 expedite', () => {
    expect(formOfDispatch(task())).toEqual({ complexity: 'medium', clarity: 'clear', expedite: false })
    expect(formOfDispatch(task({ complexity: 'low', clarity: 'judgment', expedite: true }))).toEqual({ complexity: 'low', clarity: 'judgment', expedite: true })
  })

  it('补丁只含变化项；没改动为空', () => {
    const t = task({ complexity: 'low' })
    expect(buildDispatchPatch(t, formOfDispatch(t))).toEqual({})
    expect(buildDispatchPatch(t, { complexity: 'high', clarity: 'clear', expedite: true })).toEqual({ complexity: 'high', expedite: true })
    expect(buildDispatchPatch(task({ expedite: true }), { complexity: 'medium', clarity: 'clear', expedite: false })).toEqual({ expedite: false })
    // 没声明过的任务改回默认值不产生补丁
    expect(buildDispatchPatch(task(), { complexity: 'medium', clarity: 'clear', expedite: false })).toEqual({})
  })

  it('最低档位随表单变化（复杂度 × 确定性矩阵）', () => {
    expect(minTierText({ complexity: 'low', clarity: 'clear' })).toBe('经济档')
    expect(minTierText({ complexity: 'low', clarity: 'judgment' })).toBe('标准档')
    expect(minTierText({ complexity: 'medium', clarity: 'clear' })).toBe('标准档')
    expect(minTierText({ complexity: 'medium', clarity: 'judgment' })).toBe('强档')
    expect(minTierText({ complexity: 'high', clarity: 'clear' })).toBe('强档')
  })

  it('快速通道提示：P0；expedite + low；expedite 但复杂度不是 low 时提醒不生效', () => {
    const f = { complexity: 'low', clarity: 'clear', expedite: true } as const
    expect(fastLaneText('P0', { ...f, expedite: false })).toContain('P0')
    expect(fastLaneText('P1', f)).toContain('快速通道')
    expect(fastLaneText('P1', { ...f, complexity: 'high' })).toContain('才生效')
    expect(fastLaneText('P1', { ...f, expedite: false })).toBeUndefined()
  })

  it('已收尾的任务不能改', () => {
    expect(canEditDispatch(task({ status: 'todo' }))).toBe(true)
    expect(canEditDispatch(task({ status: 'in_progress' }))).toBe(true)
    expect(canEditDispatch(task({ status: 'merged' }))).toBe(false)
    expect(canEditDispatch(task({ status: 'cancelled' }))).toBe(false)
  })
})
