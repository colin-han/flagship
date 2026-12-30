import { describe, expect, it } from 'vitest'
import type { Task } from '../../src/shared/types'
import { childrenOf, mainRowStatus, pendingCount, rowStatusOf, taskStatusText, topTasks } from '../../src/renderer/mainView'
import { splitTasks } from '../../src/renderer/rightPanelLogic'
import { mainStatusOf } from '../../src/renderer/taskRowLogic'
import { waitLookup } from '../../src/shared/taskWait'
import { primaryTargets } from '../../src/renderer/shortcuts'

const task = (id: string, extra: Partial<Task> = {}): Task => ({ id, title: id, status: 'todo', priority: 'P1', createdBy: 'demo', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', body: '', ...extra })
const main = (id: string, extra: Partial<Task> = {}): Task => task(id, { main: { tentative: false }, ...extra })
const sub = (id: string, parentId: string, extra: Partial<Task> = {}): Task => task(id, { parentId, ...extra })
const NOW = Date.parse('2026-01-01T00:10:00.000Z')

describe('子任务合入后的状态（TK-574）', () => {
  it.each(['todo', 'in_progress', 'review', 'cancelled'] as const)('主任务 %s（没进主工作分支）：显示「已合入主任务」', (status) => {
    const all = [main('TK-1', { status }), sub('TK-2', 'TK-1', { status: 'merged' })]
    expect(taskStatusText(all[1] as Task, all, true, undefined)).toBe('已合入主任务')
    expect(mainStatusOf(all[1] as Task, 'merged', NOW, true, all)).toMatchObject({ kind: 'inMain', label: '已合入主任务' })
  })

  it('主任务合回后按现有规则显示', () => {
    const all = [main('TK-1', { status: 'merged' }), sub('TK-2', 'TK-1', { status: 'merged' })]
    expect(taskStatusText(all[1] as Task, all, true, undefined)).toBe('待发布')
    expect(taskStatusText(all[1] as Task, all, false, undefined)).toBe('已完成')
    expect(mainStatusOf(all[1] as Task, 'merged', NOW, true, all)).toMatchObject({ label: '待发布' })
  })

  it('没合回的子任务不进待发布分组，也不计数；合回后计入', () => {
    const before = [main('TK-1', { status: 'in_progress' }), sub('TK-2', 'TK-1', { status: 'merged' }), task('TK-3', { status: 'merged' })]
    expect(splitTasks(before, NOW, true).pending.map((t) => t.id)).toEqual(['TK-3'])
    expect(pendingCount(before, true)).toBe(1)
    const after = before.map((t) => (t.id === 'TK-1' ? { ...t, status: 'merged' as const } : t))
    expect(splitTasks(after, NOW, true).pending.map((t) => t.id).sort()).toEqual(['TK-1', 'TK-3'])
    expect(pendingCount(after, true)).toBe(3)
  })
})

describe('层级（TK-574）', () => {
  const all = [main('TK-1'), sub('TK-3', 'TK-1', { status: 'in_progress' }), sub('TK-2', 'TK-1', { status: 'merged' }), task('TK-4', { status: 'review' }), sub('TK-9', 'TK-8')]

  it('分组只看顶层；找不到主任务的子任务照常单独显示', () => {
    expect(topTasks(all).map((t) => t.id)).toEqual(['TK-1', 'TK-4', 'TK-9'])
    expect(childrenOf('TK-1', all).map((t) => t.id)).toEqual(['TK-2', 'TK-3'])
  })

  it('主任务按最紧要的子任务排序', () => {
    expect(splitTasks(all, NOW, false).open.map((t) => t.id)).toEqual(['TK-1', 'TK-4', 'TK-9'])
  })

  it('⌘数字按显示顺序编号：展开的主任务后面接子任务，收起的不编', () => {
    const refs = (expanded: boolean): string[] => primaryTargets([], [], all, NOW, false, [], () => expanded).map((t) => t.ref)
    expect(refs(true)).toEqual(['TK-1', 'TK-3', 'TK-4', 'TK-9'])
    expect(refs(false)).toEqual(['TK-1', 'TK-4', 'TK-9'])
  })
})

describe('主任务那一行的状态（TK-574）', () => {
  const row = (m: Task, subs: Task[]): string | undefined => mainRowStatus(m, [m, ...subs])?.label

  it('步骤和完成数', () => {
    const half = [sub('TK-2', 'TK-1', { status: 'merged' }), sub('TK-3', 'TK-1', { status: 'in_progress' }), sub('TK-4', 'TK-1', { status: 'cancelled' })]
    const full = [sub('TK-2', 'TK-1', { status: 'merged' })]
    expect(row(main('TK-1'), [])).toBe('待拆子任务')
    expect(row(main('TK-1'), half)).toBe('进行中 · 1/2')
    expect(row(main('TK-1'), full)).toBe('待验收 · 1/1')
    expect(row(main('TK-1', { status: 'in_progress' }), full)).toBe('验收中 · 1/1')
    expect(row(main('TK-1', { status: 'review', main: { tentative: true } }), full)).toBe('等你确认 · 1/1')
    expect(row(main('TK-1', { status: 'review' }), full)).toBe('合回中 · 1/1')
  })

  it('已合回 / 已取消 / 等待中等按普通任务显示', () => {
    expect(mainRowStatus(main('TK-1', { status: 'merged' }), [])).toBeUndefined()
    expect(mainRowStatus(main('TK-1', { status: 'cancelled' }), [])).toBeUndefined()
    expect(mainRowStatus(main('TK-1', { status: 'blocked' }), [])).toBeUndefined()
    expect(mainRowStatus(task('TK-1'), [])).toBeUndefined()
  })

  it('等待中 / 打回时仍带完成数（D-131）；已收尾、没有子任务的和普通任务不带', () => {
    const subs = [sub('TK-2', 'TK-1', { status: 'merged' }), sub('TK-3', 'TK-1', { status: 'todo' })]
    const label = (t: Task, own: Task[] = subs): string => {
      const tasks = [t, ...own]
      return rowStatusOf(t, t.status, NOW, true, tasks, waitLookup({ now: NOW, project: 'demo', tasks, discussions: [], phases: [], resources: null })(t)).label
    }
    expect(label(main('TK-1', { status: 'blocked' }))).toBe('等待中 · 1/2')
    expect(label(main('TK-1', { status: 'todo', notBefore: '2026-01-02T00:00:00.000Z' }))).toBe('等待中 · 1/2')
    expect(label(main('TK-1'))).toBe('进行中 · 1/2') // 只等自己的子任务：照常显示步骤
    expect(label(main('TK-1', { status: 'rejected' }))).toBe('打回 · 1/2')
    expect(label(main('TK-1', { status: 'merged' }))).toBe('待发布')
    expect(label(main('TK-1', { status: 'cancelled' }))).toBe('已取消')
    expect(label(main('TK-1', { status: 'blocked' }), [])).toBe('等待中')
    expect(label(task('TK-9', { status: 'blocked' }))).toBe('等待中')
  })
})
