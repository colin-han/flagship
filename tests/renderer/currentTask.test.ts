import { describe, expect, it } from 'vitest'
import type { SessionStatus, Task } from '@shared/types'
import { currentTasksOf, mergingChipOf, taskChipOf } from '../../src/renderer/currentTask'

const task = (id: string, status: Task['status'], assignee: string | undefined, updatedAt = '2026-02-01T10:00:00Z', title = `title-${id}`): Task => ({
  id,
  title,
  status,
  priority: 'P1',
  createdBy: 'x',
  assignee,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt,
  body: ''
})
const W = 'p-worker-1'
const sess = (status: SessionStatus): { name: string; status: SessionStatus }[] => [{ name: W, status }]

describe('currentTasksOf', () => {
  it('只取该会话名下 in_progress / rejected / claimed / review 的任务', () => {
    const tasks = [
      task('TK-1', 'in_progress', W),
      task('TK-2', 'merged', W),
      task('TK-3', 'cancelled', W),
      task('TK-4', 'done', W),
      task('TK-5', 'todo', W),
      task('TK-6', 'in_progress', 'p-worker-2'),
      task('TK-7', 'in_progress', undefined)
    ]
    expect(currentTasksOf(tasks, W).map((t) => t.id)).toEqual(['TK-1'])
    expect(currentTasksOf(tasks, 'nobody')).toEqual([])
    expect(currentTasksOf([], W)).toEqual([])
  })

  it('状态优先级：执行中 > 被打回 > 已认领 > 待合并', () => {
    const tasks = [task('TK-1', 'review', W), task('TK-3', 'rejected', W), task('TK-4', 'in_progress', W)]
    expect(currentTasksOf(tasks, W).map((t) => t.id)).toEqual(['TK-4', 'TK-3', 'TK-1'])
  })

  it('同级取最近更新的；完全相同再按任务号；不修改入参', () => {
    const tasks = [
      task('TK-1', 'in_progress', W, '2026-02-01T09:00:00Z'),
      task('TK-2', 'in_progress', W, '2026-02-01T11:00:00Z'),
      task('TK-3', 'in_progress', W, '2026-02-01T11:00:00Z')
    ]
    const copy = [...tasks]
    expect(currentTasksOf(tasks, W).map((t) => t.id)).toEqual(['TK-2', 'TK-3', 'TK-1'])
    expect(tasks).toEqual(copy)
  })
})

describe('taskChipOf', () => {
  it('没有当前任务：不显示标签（任务合并后标签消失）', () => {
    expect(taskChipOf([task('TK-1', 'merged', W)], { name: W }, sess('idle'))).toBeUndefined()
    expect(taskChipOf([], { name: W }, sess('idle'))).toBeUndefined()
  })

  it('执行中：只显示任务号，普通色；点击目标是该任务', () => {
    expect(taskChipOf([task('TK-46', 'in_progress', W, undefined, '修 bug')], { name: W }, sess('busy'))).toEqual({
      text: 'TK-46',
      tone: 'active',
      taskId: 'TK-46',
      title: 'TK-46 执行中 · 修 bug'
    })
  })

  it('review 显示为"TK-46 待合并"（淡色）；普通打回是中性灰（rejected），连续打回 3 次 / 久未处理才是橙色（rejected-alert）', () => {
    expect(taskChipOf([task('TK-46', 'review', W)], { name: W }, sess('idle'))).toMatchObject({ text: 'TK-46 待合并', tone: 'review' })
    const fresh = { ...task('TK-46', 'rejected', W), updatedAt: new Date().toISOString() }
    expect(taskChipOf([fresh], { name: W }, sess('idle'))).toMatchObject({ text: 'TK-46', tone: 'rejected' })
    expect(taskChipOf([{ ...fresh, rejectionCount: 3 }], { name: W }, sess('idle'))).toMatchObject({ tone: 'rejected-alert' })
    const old = { ...fresh, updatedAt: new Date(Date.now() - 31 * 60_000).toISOString() }
    expect(taskChipOf([old], { name: W }, sess('idle'))).toMatchObject({ tone: 'rejected-alert' })
    // 可注入"现在"：同一个任务，时间推到 31 分钟后就变橙
    expect(taskChipOf([fresh], { name: W }, sess('idle'), Date.parse(fresh.updatedAt) + 31 * 60_000)).toMatchObject({ tone: 'rejected-alert' })
  })

  it('多个任务：第一个 + N，悬停列出全部任务号、状态与标题', () => {
    const chip = taskChipOf(
      [task('TK-1', 'in_progress', W, undefined, '甲'), task('TK-2', 'review', W, undefined, '乙'), task('TK-3', 'rejected', W, undefined, '丙')],
      { name: W },
      sess('busy')
    )
    expect(chip?.text).toBe('TK-1 +2')
    expect(chip?.taskId).toBe('TK-1')
    expect(chip?.title.split('\n')).toEqual(['TK-1 执行中 · 甲', 'TK-3 已打回 · 丙', 'TK-2 待审查 · 乙'])
  })

  it('执行中的任务：负责人忙碌时普通色', () => {
    const t = [task('TK-9', 'in_progress', W)]
    expect(taskChipOf(t, { name: W }, sess('busy'))).toMatchObject({ tone: 'active', title: 'TK-9 执行中 · title-TK-9' })
  })
})

describe('执行时段标注（TK-103）', () => {
  it('左栏任务号旁加 ⏰，悬停显示窗口', () => {
    const t = { ...task('TK-79', 'in_progress', W), schedule: { window: '18:00-09:00' } }
    const chip = taskChipOf([t], { name: W }, sess('busy'))
    expect(chip?.text).toBe('TK-79 ⏰')
    expect(chip?.title).toContain('⏰ 18:00–09:00')
    expect(taskChipOf([task('TK-1', 'in_progress', W)], { name: W }, sess('busy'))?.text).toBe('TK-1')
  })
})

describe('reviewer 合并标签（TK-434）', () => {
  it('有 merging.taskId：显示该任务号、悬停含标题与合并分钟数，点击的任务号即 taskId', () => {
    const chip = mergingChipOf([task('TK-9', 'review', undefined, undefined, '修复登录')], { merging: { taskId: 'TK-9', minutes: 4 } })
    expect(chip?.text).toBe('TK-9 合并中')
    expect(chip?.taskId).toBe('TK-9')
    expect(chip?.title).toBe('TK-9 · 修复登录\n合并中 4 分钟')
  })

  it('没有 taskId（只有合并中的分钟数）或没有 merging：不显示标签，不按任务列表猜', () => {
    const tasks = [task('TK-9', 'review', undefined)]
    expect(mergingChipOf(tasks, { merging: { minutes: 4 } })).toBeUndefined()
    expect(mergingChipOf(tasks, {})).toBeUndefined()
  })

  it('压力段（TK-438）：显示「压力段 TK-a +N」，悬停列出覆盖的任务与已跑分钟数', () => {
    const chip = mergingChipOf([], { merging: { kind: 'stress', taskId: 'TK-8', taskIds: ['TK-8', 'TK-9'], minutes: 6 } })
    expect(chip?.text).toBe('压力段 TK-8 +1')
    expect(chip?.taskId).toBe('TK-8')
    expect(chip?.title).toBe('压力段覆盖：TK-8、TK-9\n已跑 6 分钟')
  })

  it('taskId 不在任务列表里时仍显示任务号，标题省略', () => {
    expect(mergingChipOf([], { merging: { taskId: 'TK-7', minutes: 1 } })?.title).toBe('TK-7\n合并中 1 分钟')
  })
})
