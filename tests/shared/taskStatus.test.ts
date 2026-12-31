import { describe, expect, it } from 'vitest'
import * as state from '@flagship/board-core'
import { taskDoc } from '../../src/main/search/searchDocs'
import { pendingCount, taskStatusText } from '../../src/renderer/mainView'
import type { Task, TaskStatus } from '../../src/shared/types'

/** 任务状态的唯一定义（TK-732）：每种状态的分类，父子任务、有无发布分支下的名称。 */

const task = (id: string, status: TaskStatus, over: Partial<Task> = {}): Task => ({ id, title: id, status, priority: 'P1', createdBy: 'architect', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', body: '', ...over })

const PREDICATES = [state.isTaskClosed, state.isTaskFinished, state.isTaskLanded, state.occupiesWorker, state.hasUnfinishedWork, state.isTaskPending, state.isTaskUnstarted, state.isTaskUnsubmitted]

//                  closed finished landed occupies inHand pending unstarted unsubmitted
const TABLE: Record<TaskStatus, string> = {
  todo:        '.....yyy',
  in_progress: '...yyy.y',
  review:      '....yy..',
  rejected:    '...yyy.y',
  blocked:     '......y.',
  merged:      'yyy.....',
  released:    'yyy.....',
  done:        'yy......',
  cancelled:   'y.......'
}

describe('每种状态的分类', () => {
  it.each(state.TASK_STATUSES)('%s', (status) => {
    expect(PREDICATES.map((p) => (p({ status }) ? 'y' : '.')).join('')).toBe(TABLE[status])
  })
})

describe('做完的任务走到了哪一步：任务列表、搜索名称一致', () => {
  // [子任务状态, 父任务状态（undefined = 没有父任务）, 有发布分支, 名称]
  const cases: Array<[TaskStatus, TaskStatus | undefined, boolean, string]> = [
    ['merged', undefined, true, '待发布'],
    ['merged', undefined, false, '已完成'],
    ['released', undefined, true, '已完成'],
    ['done', undefined, true, '已完成'],
    ['cancelled', undefined, true, '已取消'],
    ['merged', 'in_progress', true, '已合入父任务'],
    ['merged', 'cancelled', true, '已合入父任务'],
    ['merged', 'cancelled', false, '已合入父任务'],
    ['merged', 'merged', true, '待发布'],
    ['merged', 'merged', false, '已完成'],
    ['merged', 'released', true, '待发布'],
    ['review', 'in_progress', true, '待合并']
  ]

  it.each(cases)('%s，父任务 %s，发布分支 %s → %s', (status, parent, hasRelease, name) => {
    const t = task('TK-2', status, parent ? { parentId: 'TK-1' } : {})
    const all = [...(parent ? [task('TK-1', parent, { main: { tentative: false } })] : []), t]
    expect(state.taskStatusName(t, all, hasRelease)).toBe(name)
    expect(taskStatusText(t, all, hasRelease, undefined)).toBe(name)
    expect(taskDoc(t, (x) => x, all, undefined, hasRelease).meta[0]).toBe(`状态：${name}`)
    // 合并计数（待发布组头）与名称一致
    expect(pendingCount(all, hasRelease)).toBe(all.filter((x) => state.taskStatusName(x, all, hasRelease) === '待发布').length)
  })
})

describe('父任务取消后，已合入它分支的子任务', () => {
  const all = [task('TK-1', 'cancelled', { main: { tentative: false }, phase: 'P-1' }), task('TK-2', 'merged', { parentId: 'TK-1', phase: 'P-1' })]

  it('阶段按收尾算（阶段能完成），但不算完成；小结口径一致', () => {
    expect(state.phaseProgress('P-1', all)).toEqual({ total: 2, finished: 2, completed: 0 })
    expect(state.isPhaseComplete('P-1', all)).toBe(true)
    const s = state.phaseSummaryStats('P-1', all)
    expect([s.plannedCount, s.leftover]).toEqual([0, []])
  })

  it('父任务还在做：既不算收尾也不算完成', () => {
    const open = [{ ...all[0], status: 'in_progress' as const }, all[1]]
    expect(state.phaseProgress('P-1', open)).toEqual({ total: 2, finished: 0, completed: 0 })
    expect(state.phaseSummaryStats('P-1', open).leftover.map((x) => x.id)).toEqual(['TK-1', 'TK-2'])
  })
})

describe('迁移表', () => {
  it('只有 app 能做的迁移，会话走不了', () => {
    const t = { id: 'TK-1', status: 'todo' as const }
    expect(() => state.assertTransition(t, 'in_progress')).toThrow('不能从状态')
    expect(() => state.assertTransition(t, 'in_progress', 'app')).not.toThrow()
  })
})
