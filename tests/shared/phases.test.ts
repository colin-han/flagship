import { describe, expect, it } from 'vitest'
import { isHeldByPhase, mentionedTaskIds, unassignedMentions, isPhaseComplete, phaseProgress, phaseSummaryStats, phaseSummaryText, sortPhases } from '../../src/shared/phases'
import type { Task } from '../../src/shared/types'

const task = (id: string, o: Partial<Task> = {}): Task =>
  ({ id, title: `任务${id}`, status: 'todo', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', ...o }) as Task
const phases = [
  { id: 'P-1', status: 'active' as const },
  { id: 'P-2', status: 'planned' as const }
]

describe('isHeldByPhase', () => {
  it('属于 planned 阶段的任务被拦住；P0 例外', () => {
    expect(isHeldByPhase({ phase: 'P-2', priority: 'P1' }, phases)).toBe(true)
    expect(isHeldByPhase({ phase: 'P-2', priority: 'P2' }, phases)).toBe(true)
    expect(isHeldByPhase({ phase: 'P-2', priority: 'P0' }, phases)).toBe(false)
  })
  it('active / 无阶段（随时通道）/ 未传阶段列表 / 阶段不存在 都不拦', () => {
    expect(isHeldByPhase({ phase: 'P-1', priority: 'P1' }, phases)).toBe(false)
    expect(isHeldByPhase({ priority: 'P1' }, phases)).toBe(false)
    expect(isHeldByPhase({ phase: 'P-2', priority: 'P1' }, undefined)).toBe(false)
    expect(isHeldByPhase({ phase: 'P-9', priority: 'P1' }, phases)).toBe(false)
  })
})

describe('阶段完成判定', () => {
  it('只看显式归属该阶段的任务；"随时"任务不影响', () => {
    const tasks = [task('TK-1', { phase: 'P-1', status: 'merged' }), task('TK-2', { phase: 'P-1', status: 'cancelled' }), task('TK-3'), task('TK-4', { phase: 'P-2' })]
    expect(phaseProgress('P-1', tasks)).toEqual({ total: 2, finished: 2, completed: 1 })
    expect(isPhaseComplete('P-1', tasks)).toBe(true)
    expect(isPhaseComplete('P-2', tasks)).toBe(false)
  })
  it('有未收尾任务或没有任务都不算完成', () => {
    expect(isPhaseComplete('P-1', [task('TK-1', { phase: 'P-1', status: 'review' })])).toBe(false)
    expect(isPhaseComplete('P-1', [task('TK-1')])).toBe(false)
  })
})

describe('阶段统计', () => {
  const tasks = [
    task('TK-1', { phase: 'P-1', status: 'merged', doneDuringPhase: 'P-1' }),
    task('TK-2', { phase: 'P-1', status: 'in_progress' }),
    task('TK-3', { status: 'released', doneDuringPhase: 'P-1' }),
    task('TK-4', { status: 'done', doneDuringPhase: 'P-2' })
  ]
  it('计划内完成 / 计划外修复 / 遗留', () => {
    const s = phaseSummaryStats('P-1', tasks)
    expect(s.planned.map((t) => t.id)).toEqual(['TK-1'])
    expect(s.unplanned.map((t) => t.id)).toEqual(['TK-3'])
    expect(s.leftover.map((t) => t.id)).toEqual(['TK-2'])
    expect(s.unplannedRatio).toBe(0.5)
    expect(phaseSummaryText(s)).toContain('计划外占比 50%')
  })
  it('没有完成任务时占比为 0', () => {
    expect(phaseSummaryStats('P-9', tasks).unplannedRatio).toBe(0)
  })
})

describe('sortPhases', () => {
  it('按 order 升序，同序按编号数字', () => {
    expect(sortPhases([{ id: 'P-10', order: 1 }, { id: 'P-2', order: 1 }, { id: 'P-3', order: 0 }]).map((p) => p.id)).toEqual(['P-3', 'P-2', 'P-10'])
  })
})

describe('正文提到但未归属（TK-231）', () => {
  it('mentionedTaskIds：按出现顺序去重，只认完整 TK-n', () => {
    expect(mentionedTaskIds('先 TK-17、TK-19，再 TK-17；ATK-5 和 TK-x 不算，TK-20。')).toEqual(['TK-17', 'TK-19', 'TK-20'])
    expect(mentionedTaskIds('没有任务号')).toEqual([])
  })
  it('unassignedMentions：只列存在且不属于该阶段的任务（含属于别的阶段的）', () => {
    const ts = [task('TK-1', { phase: 'P-1' }), task('TK-2'), task('TK-3', { phase: 'P-2' })]
    const p = { id: 'P-1', goal: '做 TK-1、TK-2、TK-3，还有不存在的 TK-99' }
    expect(unassignedMentions(p, ts).map((t) => t.id)).toEqual(['TK-2', 'TK-3'])
    expect(unassignedMentions({ id: 'P-1', goal: '' }, ts)).toEqual([])
  })
})
