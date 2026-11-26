import { describe, expect, it } from 'vitest'
import { CREATED_TASKS_VISIBLE, schedulerOwner, tasksCreatedBy, visibleCreatedTasks } from '../../src/shared/createdTasks'

const t = (id: string, createdBy: string, createdAt: string): { id: string; createdBy: string; createdAt: string } => ({ id, createdBy, createdAt })

describe('tasksCreatedBy（TK-304）', () => {
  const tasks = [
    t('TK-1', 'scheduler:S-1', '2026-01-01T00:00:00Z'),
    t('TK-2', 'scheduler:S-2', '2026-01-02T00:00:00Z'),
    t('TK-3', 'scheduler:S-1', '2026-01-03T00:00:00Z'),
    t('TK-4', 'flagship-health-watcher', '2026-01-04T00:00:00Z'),
    t('TK-5', 'health-watcher', '2026-01-05T00:00:00Z'),
    t('TK-6', 'flagship-architect', '2026-01-06T00:00:00Z')
  ]

  it('scheduler：只匹配 scheduler:<S-n>，创建时间倒序', () => {
    expect(schedulerOwner('S-1')).toBe('scheduler:S-1')
    expect(tasksCreatedBy(tasks, [schedulerOwner('S-1')]).map((x) => x.id)).toEqual(['TK-3', 'TK-1'])
    expect(tasksCreatedBy(tasks, [schedulerOwner('S-9')])).toEqual([])
  })

  it('Monitor：会话名与内部名都算（迁移前后建的任务都在）', () => {
    expect(tasksCreatedBy(tasks, ['health-watcher', 'flagship-health-watcher']).map((x) => x.id)).toEqual(['TK-5', 'TK-4'])
  })

  it('创建时间相同按任务号倒序；时间无法解析排最后', () => {
    const same = [t('TK-8', 'o', '2026-01-01T00:00:00Z'), t('TK-10', 'o', '2026-01-01T00:00:00Z'), t('TK-9', 'o', 'bad')]
    expect(tasksCreatedBy(same, ['o']).map((x) => x.id)).toEqual(['TK-10', 'TK-8', 'TK-9'])
  })

  it('不修改入参', () => {
    const copy = [...tasks]
    tasksCreatedBy(tasks, [schedulerOwner('S-1')])
    expect(tasks).toEqual(copy)
  })
})

describe('visibleCreatedTasks', () => {
  const list = Array.from({ length: 25 }, (_, i) => i)
  it('默认最近 20 条，超过时给出隐藏数；showAll 全部', () => {
    expect(CREATED_TASKS_VISIBLE).toBe(20)
    expect(visibleCreatedTasks(list, false)).toEqual({ shown: list.slice(0, 20), hidden: 5 })
    expect(visibleCreatedTasks(list, true)).toEqual({ shown: list, hidden: 0 })
    expect(visibleCreatedTasks(list.slice(0, 20), false).hidden).toBe(0)
  })
})
