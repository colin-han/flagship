import { describe, expect, it } from 'vitest'
import type { Task } from '@shared/types'
import { executorOf, foldChips, mainStatusOf, openRank, requirementBadge, secondaryChips, shortSessionName, rowWait, shortWait, sortOpenTasks, taskNumber, type WaitOf } from '../../src/renderer/taskRowLogic'
import { splitTasks } from '../../src/renderer/rightPanelLogic'
import { phaseSections } from '../../src/renderer/phaseLogic'
import { waitLookup } from '../../src/shared/taskWait'
import { numberMap, primaryTargets } from '../../src/renderer/shortcuts'

const NOW = Date.parse('2026-02-01T12:00:00Z')
const MIN = 60_000
const at = (ms: number): string => new Date(NOW - ms).toISOString()
const task = (id: string, status: Task['status'], over: Partial<Task> = {}): Task => ({
  id,
  title: id,
  status,
  priority: 'P1',
  createdBy: 'x',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: at(MIN),
  body: '',
  ...over
})

const lookup = (tasks: readonly Task[], discussions: { id: string; status: 'needs-user' | 'discussing' }[] = []): WaitOf => waitLookup({ now: NOW, project: 'demo', tasks, discussions, phases: [], resources: null })
const later = new Date(NOW + 60 * MIN).toISOString()

describe('mainStatusOf：每个任务一个主状态', () => {
  const st = (t: Task, hasRelease = false): ReturnType<typeof mainStatusOf> => mainStatusOf(t, t.status, NOW, hasRelease, [], lookup([t], [{ id: 'D-1', status: 'needs-user' }])(t))
  it('按优先级取：等待中 > 打回 > 停滞 > 执行中 > 待合并 > 待派单', () => {
    expect(st(task('TK-1', 'blocked', { blockedOn: { reason: '等结论' } }))).toEqual({ kind: 'waiting', label: '等待中', tone: 'blocked' })
    expect(st(task('TK-1', 'todo', { notBefore: later }))).toEqual({ kind: 'waiting', label: '等待中', tone: 'blocked' })
    expect(st(task('TK-1', 'blocked', { blockedOn: { discussions: ['D-1'] } })).tone).toBe('alert') // 等用户处理的用醒目颜色
    expect(st(task('TK-1', 'rejected')).kind).toBe('rejected')
    expect(st(task('TK-1', 'in_progress', { updatedAt: at(5 * 60 * MIN) })).kind).toBe('stalled')
    expect(st(task('TK-1', 'in_progress')).kind).toBe('running')
    expect(st(task('TK-1', 'review')).kind).toBe('review')
    expect(st(task('TK-1', 'todo')).kind).toBe('todo')
  })
  it('颜色：review 是强调色不是红；执行中橙；普通打回中性，连续打回与停滞红', () => {
    expect(st(task('TK-1', 'review')).tone).toBe('accent')
    expect(st(task('TK-1', 'in_progress')).tone).toBe('warn')
    expect(st(task('TK-1', 'rejected')).tone).toBe('neutral')
    expect(st(task('TK-1', 'rejected', { rejectionCount: 3 })).tone).toBe('alert')
    expect(st(task('TK-1', 'in_progress', { updatedAt: at(5 * 60 * MIN) })).tone).toBe('alert')
  })
  it('merged：设置了发布分支为待发布，否则已完成', () => {
    expect(st(task('TK-1', 'merged'), true).label).toBe('待发布')
    expect(st(task('TK-1', 'merged'), false).label).toBe('已完成')
    expect(mainStatusOf(task('TK-1', 'in_progress'), 'in_progress', NOW, false).label).toBe('执行中')
  })
})

describe('worker：负责人短名', () => {
  it('短名去掉项目前缀', () => {
    expect(shortSessionName('flagship-worker-ui')).toBe('worker-ui')
    expect(shortSessionName('solo')).toBe('solo')
  })
  it('有负责人显示负责人短名，没有则为空', () => {
    expect(executorOf({ assignee: 'flagship-worker-ui' })).toEqual({ text: 'worker-ui', title: '负责人 flagship-worker-ui' })
    expect(executorOf({})).toBeNull()
  })
})

describe('组内排序：状态档 → 优先级 → 任务号倒序', () => {
  it('等用户处理 → 需要关注 → 执行中 → 待合并 → 待派单 → 其他等待中', () => {
    const tasks = [
      task('TK-1', 'blocked', { blockedOn: { reason: 'x' } }),
      task('TK-2', 'todo', { notBefore: later }),
      task('TK-8', 'blocked', { blockedOn: { discussions: ['D-1'] } }),
      task('TK-3', 'todo'),
      task('TK-4', 'review'),
      task('TK-5', 'in_progress'),
      task('TK-6', 'rejected'),
      task('TK-7', 'in_progress', { updatedAt: at(5 * 60 * MIN) })
    ]
    expect(sortOpenTasks(tasks, NOW, undefined, lookup(tasks, [{ id: 'D-1', status: 'needs-user' }])).map((t) => t.id)).toEqual(['TK-8', 'TK-7', 'TK-6', 'TK-5', 'TK-4', 'TK-3', 'TK-2', 'TK-1'])
  })
  it('同档先按优先级，再按任务号倒序；不修改入参', () => {
    const tasks = [task('TK-9', 'todo'), task('TK-10', 'todo'), task('TK-2', 'todo', { priority: 'P0' }), task('TK-3', 'todo', { priority: 'P2' })]
    const copy = [...tasks]
    expect(sortOpenTasks(tasks, NOW).map((t) => t.id)).toEqual(['TK-2', 'TK-10', 'TK-9', 'TK-3'])
    expect(tasks).toEqual(copy)
    expect(taskNumber('TK-199')).toBe(199)
    expect(openRank(task('TK-1', 'in_progress'), NOW)).toBe(2)
  })
  it('父任务只等自己的子任务时不算等待中', () => {
    const main = task('TK-1', 'todo', { main: { tentative: false } })
    const all = [main, task('TK-2', 'todo', { parentId: 'TK-1' })]
    expect(rowWait(main, lookup(all)(main))).toBeUndefined()
    const held = { ...main, notBefore: later }
    expect(rowWait(held, lookup([held, all[1]])(held))?.items.map((i) => i.kind)).toEqual(['subtasks', 'time'])
  })
})

describe('⌘数字编号与右栏显示顺序一致', () => {
  const tasks = [task('TK-1', 'todo'), task('TK-2', 'review'), task('TK-3', 'in_progress'), task('TK-4', 'rejected'), task('TK-5', 'blocked'), task('TK-6', 'todo', { priority: 'P0' })]
  it('无阶段：编号顺序 = splitTasks.open 里可编号的任务（等待中的 blocked 不编号）', () => {
    const shown = splitTasks(tasks, NOW, false).open.map((t) => t.id)
    expect(shown).toEqual(['TK-4', 'TK-3', 'TK-2', 'TK-6', 'TK-1', 'TK-5'])
    const nums = numberMap(primaryTargets([], [], tasks, NOW, false))
    expect([...nums.keys()]).toEqual(shown.filter((id) => id !== 'TK-5'))
    expect(nums.get('TK-4')).toBe(1)
  })
  it('有阶段：同一组内的顺序同样按状态档', () => {
    const phases = [{ id: 'P-1', title: 'a', status: 'active' as const, order: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', goal: '' }]
    const inPhase = tasks.map((t) => ({ ...t, phase: 'P-1' }))
    const cur = phaseSections(inPhase, phases, NOW, false).sections.find((s) => s.kind === 'current')
    const nums = numberMap(primaryTargets([], [], inPhase, NOW, false, phases))
    expect([...nums.keys()]).toEqual((cur?.open ?? []).map((t) => t.id).filter((id) => id !== 'TK-5'))
    expect(nums.get('TK-4')).toBe(1)
  })
})

describe('次要信息折叠', () => {
  const all = secondaryChips({
    unread: 2,
    dep: { title: '依赖 TK-1' },
    schedule: { text: '⏰ 18:00-09:00', title: '每天时段' },
    rejection: '合并冲突',
    merge: { text: 'abc1234 11-20 10:00', title: 'abc1234' },
    phase: 'P-2'
  })
  it('按重要性排序：未读 > 依赖 > 每天时段 > 打回原因 > 合并提交 > 阶段', () => {
    expect(all.map((c) => c.key)).toEqual(['unread', 'dep', 'schedule', 'rejection', 'merge', 'phase'])
    expect(all[0]).toMatchObject({ text: '💬2', tone: 'alert' })
  })
  it('没有信息时为空', () => {
    expect(secondaryChips({ unread: 0 })).toEqual([])
  })
  it('放不下的折叠成 +n，完整内容进 tooltip，不丢信息', () => {
    const f = foldChips(all, 3)
    expect(f.shown.map((c) => c.key)).toEqual(['unread', 'dep', 'schedule'])
    expect(f.hidden).toBe(3)
    expect(f.hiddenTitle.split('\n')).toHaveLength(3)
    expect(f.hiddenTitle).toContain('合并冲突')
    expect(f.hiddenTitle).toContain('P-2')
    expect(foldChips(all.slice(0, 2), 3)).toMatchObject({ hidden: 0, hiddenTitle: '' })
  })
})

describe('级别标识与等待原因（D-40）', () => {
  it('requirementBadge：未声明按默认 3 级； L1…L5，tooltip 写含义与可接档位', () => {
    expect(requirementBadge({}).text).toBe('L3')
    expect(requirementBadge({ level: 5 }).text).toBe('L5')
    expect(requirementBadge({ level: 5 }).title).toContain('本任务 5 级：小改动、做法明确；可接档位 L')
    expect(requirementBadge({ level: 5 }).title).toContain('难度级别 L1–L5')
    expect(requirementBadge({ level: 2 })?.title).toContain('可接档位 H / M')
  })

  it('shortWait：去掉括号补充并限长', () => {
    expect(shortWait('预留名额只接快速通道（P0 / 用户在等的小改动）')).toBe('预留名额只接快速通道')
    expect(shortWait('等原负责人 flagship-worker-ui（最多 15 分钟，之后改派）')).toBe('等原负责人 flagship…')
    expect(shortWait('没有空闲 worker')).toBe('没有空闲 worker')
  })

  it('secondaryChips：排队原因排在未读之后、依赖之前；难度级别标识在时间类之后', () => {
    const chips = secondaryChips({ unread: 1, wait: { text: '没有空闲 worker', title: '没有空闲 worker' }, dep: { title: 't' }, req: { text: 'L·明确', title: 't' }, rejection: '冲突' })
    expect(chips.map((c) => c.key)).toEqual(['unread', 'wait', 'dep', 'req', 'rejection'])
    expect(chips[1]).toMatchObject({ text: '⏳ 没有空闲 worker', tone: 'waiting' })
  })
})
