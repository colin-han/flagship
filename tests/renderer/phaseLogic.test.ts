import { describe, expect, it } from 'vitest'
import type { Phase, Task } from '@shared/types'
import { phaseSections, completionPrompt, currentGroupTitle, futureGroupTitle, groupTasksByPhase, hasPhases, phaseActions, phaseOptions, progressPercent, reorderPatches, startDisabledReason, taskPhaseNote } from '../../src/renderer/phaseLogic'
import { isRoadmapKey } from '../../src/renderer/shortcuts'
import { phaseProgress } from '@flagship/board-core'
import { primaryTargets } from '../../src/renderer/shortcuts'

const phase = (id: string, status: Phase['status'], order: number, title = id): Phase => ({ id, title, status, order, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', goal: '' })
const task = (id: string, status: Task['status'], p?: string, priority: Task['priority'] = 'P1'): Task => ({ id, title: id, status, priority, createdBy: 'x', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', body: '', phase: p })

const phases = [phase('P-1', 'done', 0), phase('P-2', 'active', 1, '稳定性'), phase('P-3', 'planned', 2, '多平台'), phase('P-4', 'planned', 3)]

describe('groupTasksByPhase（TK-183）', () => {
  const tasks = [task('TK-1', 'todo'), task('TK-2', 'merged', 'P-2'), task('TK-3', 'in_progress', 'P-2'), task('TK-4', 'todo', 'P-3'), task('TK-5', 'merged', 'P-1'), task('TK-6', 'todo', 'P-9')]
  const g = groupTasksByPhase(tasks, phases)
  it('随时 = 没有阶段 + 阶段已完成 / 不存在的任务', () => {
    expect(g.anytime.map((t) => t.id)).toEqual(['TK-1', 'TK-5', 'TK-6'])
  })
  it('当前阶段与进度', () => {
    expect(g.current?.phase.id).toBe('P-2')
    expect(g.current?.tasks.map((t) => t.id)).toEqual(['TK-2', 'TK-3'])
    expect(g.current?.progress).toEqual({ total: 2, finished: 1, completed: 1 })
    expect(currentGroupTitle(g.current!.phase)).toBe('P-2 稳定性')
  })
  it('未来阶段按 order，空阶段也保留；标题带任务数', () => {
    expect(g.future.map((f) => f.phase.id)).toEqual(['P-3', 'P-4'])
    expect(g.future.map((f) => f.tasks.length)).toEqual([1, 0])
    expect(futureGroupTitle(g.future[0]!.phase)).toBe('未来期 · P-3 多平台')
  })
  it('没有 active 阶段时 current 为 null；没有阶段时不分组', () => {
    expect(groupTasksByPhase(tasks, [phase('P-3', 'planned', 0)]).current).toBeNull()
    expect(hasPhases([])).toBe(false)
    expect(hasPhases([phase('P-1', 'archived', 0)])).toBe(false)
    expect(hasPhases(phases)).toBe(true)
  })
  it('不修改入参', () => {
    const copy = [...tasks]
    groupTasksByPhase(tasks, phases)
    expect(tasks).toEqual(copy)
  })
})

describe('进度与小结相关', () => {
  it('progressPercent：取整，没有任务为 0', () => {
    expect(progressPercent({ total: 0, finished: 0, completed: 0 })).toBe(0)
    expect(progressPercent(phaseProgress('P-2', [task('a', 'merged', 'P-2'), task('b', 'todo', 'P-2'), task('c', 'cancelled', 'P-2')]))).toBe(67)
  })
})

describe('reorderPatches：上移 / 下移', () => {
  it('交换相邻阶段并按位置重排 order', () => {
    const ps = [phase('P-1', 'planned', 0), phase('P-2', 'planned', 1), phase('P-3', 'planned', 2)]
    expect(reorderPatches(ps, 'P-3', -1)).toEqual([{ id: 'P-3', order: 1 }, { id: 'P-2', order: 2 }])
  })
  it('order 并列时也能得到确定顺序', () => {
    const ps = [phase('P-1', 'planned', 5), phase('P-2', 'planned', 5)]
    expect(reorderPatches(ps, 'P-2', -1)).toEqual([{ id: 'P-2', order: 0 }, { id: 'P-1', order: 1 }])
  })
  it('到头 / 不存在返回空', () => {
    const ps = [phase('P-1', 'planned', 0), phase('P-2', 'planned', 1)]
    expect(reorderPatches(ps, 'P-1', -1)).toEqual([])
    expect(reorderPatches(ps, 'P-2', 1)).toEqual([])
    expect(reorderPatches(ps, 'P-9', 1)).toEqual([])
  })
})

describe('开始 / 操作', () => {
  it('已有 active 阶段时"开始"禁用并说明原因', () => {
    expect(startDisabledReason(phases[2]!, phases)).toContain('P-2')
    expect(startDisabledReason(phases[2]!, [phase('P-3', 'planned', 0)])).toBeNull()
    expect(startDisabledReason(phases[1]!, phases)).toContain('未来期')
  })
  it('各状态可用的操作', () => {
    expect(phaseActions('planned')).toEqual({ start: true, done: false, archive: true })
    expect(phaseActions('active')).toEqual({ start: false, done: true, archive: false })
    expect(phaseActions('done')).toEqual({ start: false, done: false, archive: true })
    expect(phaseActions('archived')).toEqual({ start: false, done: false, archive: false })
  })
})

describe('completionPrompt：阶段完成提示', () => {
  it('active 阶段任务全部收尾 → 提示并给出下一阶段', () => {
    const r = completionPrompt([task('a', 'merged', 'P-2'), task('b', 'cancelled', 'P-2')], phases)
    expect(r?.phase.id).toBe('P-2')
    expect(r?.next?.id).toBe('P-3')
  })
  it('还有未收尾任务、没有任务、没有 active 阶段、"随时"任务都不触发', () => {
    expect(completionPrompt([task('a', 'merged', 'P-2'), task('b', 'todo', 'P-2')], phases)).toBeNull()
    expect(completionPrompt([], phases)).toBeNull()
    expect(completionPrompt([task('a', 'merged', 'P-2')], [phase('P-3', 'planned', 0)])).toBeNull()
    expect(completionPrompt([task('a', 'todo')], phases)).toBeNull()
  })
  it('没有后续阶段时 next 为 null', () => {
    expect(completionPrompt([task('a', 'merged', 'P-2')], [phase('P-2', 'active', 0)])?.next).toBeNull()
  })
})

describe('任务详情的阶段字段', () => {
  it('P0 不受阶段限制；未来阶段的非 P0 暂不派单；其余无提示', () => {
    expect(taskPhaseNote(task('a', 'todo', 'P-3', 'P0'), phases)?.text).toBe('P0 不受阶段限制')
    expect(taskPhaseNote(task('a', 'todo', 'P-3'), phases)?.text).toBe('未来期，暂不派单')
    expect(taskPhaseNote({ ...task('a', 'todo', 'P-3'), phaseReleased: 'P-3' }, phases)?.text).toBe('未来期，这个任务已放行')
    expect(taskPhaseNote(task('a', 'todo', 'P-2'), phases)).toBeNull()
    expect(taskPhaseNote(task('a', 'todo'), phases)).toBeNull()
  })
  it('下拉：随时 + 未来 / 进行中阶段；任务当前所属阶段总在里面', () => {
    expect(phaseOptions(phases, undefined).map((o) => o.value)).toEqual(['', 'P-2', 'P-3', 'P-4'])
    expect(phaseOptions(phases, 'P-1').map((o) => o.value)).toEqual(['', 'P-1', 'P-2', 'P-3', 'P-4'])
    expect(phaseOptions(phases, undefined)[2]?.label).toContain('未来期')
  })
})

describe('isRoadmapKey：⇧⌘M', () => {
  const key = (o: Partial<{ code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({ code: 'KeyM', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o })
  it('mac：⇧⌘M 触发；缺 ⇧、多 ⌥ / ⌃、别的键不触发', () => {
    expect(isRoadmapKey(key({ metaKey: true, shiftKey: true }), true)).toBe(true)
    expect(isRoadmapKey(key({ metaKey: true }), true)).toBe(false)
    expect(isRoadmapKey(key({ metaKey: true, shiftKey: true, altKey: true }), true)).toBe(false)
    expect(isRoadmapKey(key({ metaKey: true, shiftKey: true, ctrlKey: true }), true)).toBe(false)
    expect(isRoadmapKey(key({ metaKey: true, shiftKey: true, code: 'KeyN' }), true)).toBe(false)
  })
  it('非 mac：Ctrl+Shift+M', () => {
    expect(isRoadmapKey(key({ ctrlKey: true, shiftKey: true }), false)).toBe(true)
    expect(isRoadmapKey(key({ metaKey: true, shiftKey: true }), false)).toBe(false)
  })
})

describe('phaseSections：待发布 / 已完成提到最外层，等待中排组末（TK-194）', () => {
  const NOW = Date.parse('2026-02-01T12:00:00Z')
  const tasks = [
    task('TK-1', 'blocked'),
    task('TK-2', 'todo'),
    task('TK-3', 'blocked', 'P-2'),
    task('TK-4', 'in_progress', 'P-2'),
    task('TK-5', 'merged', 'P-2'),
    task('TK-6', 'todo', 'P-3'),
    task('TK-7', 'merged', 'P-1'),
    task('TK-8', 'merged')
  ]
  it('顺序：随时 → 当前阶段 → 未来阶段；组内只有未收尾任务，等待中在最后', () => {
    const v = phaseSections(tasks, phases, NOW, true)
    expect(v.sections.map((s) => s.kind)).toEqual(['anytime', 'current', 'future', 'future'])
    expect(v.sections[0]!.open.map((t) => t.id)).toEqual(['TK-2', 'TK-1'])
    expect(v.sections[1]!.open.map((t) => t.id)).toEqual(['TK-4', 'TK-3'])
    expect(v.sections[2]!.open.map((t) => t.id)).toEqual(['TK-6'])
    expect(v.sections[3]!.open).toEqual([])
  })
  it('待发布（有发布分支时的 merged）全部阶段合并，已完成同理；标题数字仍按阶段内全部任务', () => {
    const v = phaseSections(tasks, phases, NOW, true)
    expect(v.pending.map((t) => t.id).sort()).toEqual(['TK-5', 'TK-7', 'TK-8'])
    expect(v.done).toEqual([])
    expect(v.sections[1]!.total).toBe(3)
    expect(v.sections[1]!.progress).toEqual({ total: 3, finished: 1, completed: 1 })
    const noRelease = phaseSections(tasks, phases, NOW, false)
    expect(noRelease.pending).toEqual([])
    expect(noRelease.done.map((t) => t.id).sort()).toEqual(['TK-5', 'TK-7', 'TK-8'])
  })
  it('⌘数字编号与显示顺序一致：随时 → 当前阶段 → 未来阶段（blocked 不编号）', () => {
    const t = primaryTargets([], [], tasks, NOW, true, phases)
    expect(t.map((x) => x.ref)).toEqual(['TK-2', 'TK-4', 'TK-6'])
  })
})
