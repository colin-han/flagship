import { describe, expect, it } from 'vitest'
import type { SessionStatus, Task } from '@shared/types'
import { currentTasksOf, taskChipOf } from '../../src/renderer/currentTask'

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
    const tasks = [task('TK-1', 'review', W), task('TK-2', 'claimed', W), task('TK-3', 'rejected', W), task('TK-4', 'in_progress', W)]
    expect(currentTasksOf(tasks, W).map((t) => t.id)).toEqual(['TK-4', 'TK-3', 'TK-2', 'TK-1'])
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

  it('兼容 TK-48：历史 claimed 且负责人在忙 → 按"执行中"显示（普通色）；负责人不忙仍是已认领', () => {
    const t = [task('TK-9', 'claimed', W)]
    expect(taskChipOf(t, { name: W }, sess('busy'))).toMatchObject({ tone: 'active', title: 'TK-9 执行中 · title-TK-9' })
    expect(taskChipOf(t, { name: W }, sess('idle'))?.title).toBe('TK-9 已认领（未开始） · title-TK-9')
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
