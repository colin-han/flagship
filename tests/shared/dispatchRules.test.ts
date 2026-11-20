import { describe, expect, it } from 'vitest'
import { AFFINITY_WAIT_MS, canDo, compareForTier, inferTier, legacyLevel, levelOf, normalizeTier, planDispatch, workerTier, type DispatchWorkerState, type TaskLevel, type WorkerTier } from '../../src/shared/dispatchRules'
import type { Task } from '../../src/shared/types'

const NOW = Date.parse('2026-01-01T12:00:00Z')
const task = (id: string, o: Partial<Task> = {}): Task => ({ id, title: id, status: 'todo', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', level: 3, ...o }) as Task
const lv = (id: string, level: TaskLevel, priority: Task['priority'] = 'P1', o: Partial<Task> = {}): Task => task(id, { level, priority, ...o })
const w = (name: string, tier: WorkerTier, o: Partial<DispatchWorkerState> = {}): DispatchWorkerState => ({ name, tier, status: 'idle', ...o })
const plan = (tasks: Task[], workers: DispatchWorkerState[], maxConcurrent?: number) => planDispatch({ now: NOW, tasks, workers, ...(maxConcurrent ? { maxConcurrent } : {}) })
const ids = (ts: Task[]): string[] => ts.map((t) => t.id)

describe('档位推断与迁移', () => {
  it('按模型名推断：opus / fable → H，sonnet / glm-5.3 / 认不出 → M，haiku / glm-4.7 → L', () => {
    expect(inferTier('opus')).toBe('H')
    expect(inferTier('fable')).toBe('H')
    expect(inferTier('sonnet')).toBe('M')
    expect(inferTier('glm-5.3')).toBe('M')
    expect(inferTier('mystery')).toBe('M')
    expect(inferTier('haiku')).toBe('L')
    expect(inferTier('glm-4.7')).toBe('L')
  })
  it('手动设置优先（兼容旧档位名）；profile 映射别名', () => {
    expect(workerTier({ model: 'haiku', tier: 'H' })).toBe('H')
    expect(workerTier({ model: 'haiku', tier: 'strong' })).toBe('H')
    expect(workerTier({ model: 'opus', tier: 'economy' })).toBe('L')
    expect(workerTier({ model: 'opus', tier: 'bogus' })).toBe('H')
    expect(workerTier({ model: 'sonnet' }, { ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7' })).toBe('L')
    expect(workerTier({ model: 'opus[1m]' }, {})).toBe('H')
  })
  it('旧档位名迁移：economy→L、standard→M、strong→H', () => {
    expect(normalizeTier('economy')).toBe('L')
    expect(normalizeTier('standard')).toBe('M')
    expect(normalizeTier('strong')).toBe('H')
    expect(normalizeTier('M')).toBe('M')
    expect(normalizeTier('x')).toBeUndefined()
  })
  it('可做级别（硬边界）：H={1,2}，M={2,3,4}，L={4,5}', () => {
    const can = (t: WorkerTier): number[] => ([1, 2, 3, 4, 5] as const).filter((l) => canDo(t, l))
    expect(can('H')).toEqual([1, 2])
    expect(can('M')).toEqual([2, 3, 4])
    expect(can('L')).toEqual([4, 5])
  })
})

describe('存量任务换算（D-40）', () => {
  it('high→1，medium+judgment→2，medium+clear→3，low+judgment→4，low+clear→5，缺省→3', () => {
    expect(legacyLevel('high', 'clear')).toBe(1)
    expect(legacyLevel('high', 'judgment')).toBe(1)
    expect(legacyLevel('medium', 'judgment')).toBe(2)
    expect(legacyLevel('medium', 'clear')).toBe(3)
    expect(legacyLevel('low', 'judgment')).toBe(4)
    expect(legacyLevel('low', 'clear')).toBe(5)
    expect(legacyLevel(undefined, undefined)).toBe(3)
    expect(legacyLevel('low', undefined)).toBe(5)
    expect(legacyLevel(undefined, 'judgment')).toBe(2)
  })
  it('没有级别的任务按 3 级', () => {
    expect(levelOf({})).toBe(3)
    expect(levelOf({ level: 1 })).toBe(1)
  })
})

describe('各档位的挑选顺序（compareForTier）', () => {
  const pool = [lv('TK-1', 2, 'P0'), lv('TK-2', 1, 'P2'), lv('TK-3', 1, 'P1'), lv('TK-4', 2, 'P1'), lv('TK-5', 1, 'P1')]
  it('H：级别升序 → P0→P1→P2 → 创建时间（P0 不再全局最先）', () => {
    expect(ids([...pool].sort(compareForTier('H')))).toEqual(['TK-3', 'TK-5', 'TK-2', 'TK-1', 'TK-4'])
  })
  it('L：级别降序 → 优先级 → 创建时间', () => {
    const l = [lv('TK-1', 4, 'P0'), lv('TK-2', 5, 'P2'), lv('TK-3', 5, 'P1'), lv('TK-4', 4, 'P1'), lv('TK-5', 5, 'P1')]
    expect(ids(l.sort(compareForTier('L')))).toEqual(['TK-3', 'TK-5', 'TK-2', 'TK-1', 'TK-4'])
  })
  it('M：只看优先级 → 创建时间，不看级别（D-40 用户更正）', () => {
    const m = [lv('TK-1', 4, 'P1'), lv('TK-2', 2, 'P2'), lv('TK-3', 3, 'P0'), lv('TK-4', 2, 'P1')]
    expect(ids(m.sort(compareForTier('M')))).toEqual(['TK-3', 'TK-1', 'TK-4', 'TK-2'])
  })
})

describe('planDispatch：硬边界', () => {
  it('1 级只给 H；5 级只给 L；3 级只给 M', () => {
    const p = plan([lv('TK-1', 1), lv('TK-2', 5), lv('TK-3', 3)], [w('m', 'M'), w('l', 'L'), w('h', 'H')])
    expect(Object.fromEntries(p.assignments.map((a) => [a.taskId, a.worker]))).toEqual({ 'TK-1': 'h', 'TK-2': 'l', 'TK-3': 'm' })
  })
  it('M 全忙时 3 级任务排队，不借给空闲的 H / L', () => {
    const p = plan([task('TK-9', { status: 'in_progress', assignee: 'm' }), lv('TK-1', 3)], [w('m', 'M'), w('h', 'H'), w('l', 'L')])
    expect(p.assignments).toEqual([])
    expect(p.waits['TK-1']).toBe('需要 M 档（3 级），M 都在忙')
  })
  it('没有能做该级别的档位：说明缺哪个档位', () => {
    expect(plan([lv('TK-1', 1)], [w('m', 'M')]).waits['TK-1']).toBe('需要 H 档（1 级），没有 H 档 worker')
    expect(plan([lv('TK-1', 5)], [w('m', 'M')]).waits['TK-1']).toBe('需要 L 档（5 级），没有 L 档 worker')
    expect(plan([task('TK-9', { status: 'in_progress', assignee: 'h' }), lv('TK-1', 2)], [w('h', 'H')]).waits['TK-1']).toBe('需要 H 或 M 档（2 级），H / M 都在忙')
  })
  it('时间线文本带级别与档位', () => {
    expect(plan([lv('TK-1', 3)], [w('worker-2', 'M')]).assignments[0].text).toBe('TK-1（3 级）→ worker-2（M 档）')
  })
})

describe('planDispatch：多个空闲 worker 的轮序（H → L → M）', () => {
  it('H 先拿 1 级、L 先拿 5 级，共享的 2 / 4 级留给 M', () => {
    // M 只看优先级：若 M 先挑会拿走 P0 的 2 级；按 H → L → M，H 先拿 1 级，L 先拿 5 级
    const tasks = [lv('TK-1', 2, 'P0'), lv('TK-2', 1, 'P2'), lv('TK-3', 4, 'P0'), lv('TK-4', 5, 'P2')]
    const p = plan(tasks, [w('m', 'M'), w('l', 'L'), w('h', 'H')])
    expect(p.assignments.map((a) => `${a.worker}:${a.taskId}`)).toEqual(['h:TK-2', 'l:TK-4', 'm:TK-1'])
    expect(p.waits['TK-3']).toBe('需要 M 或 L 档（4 级），M / L 都在忙')
  })
  it('H 没有 1 级时拿 2 级；L 没有 5 级时拿 4 级', () => {
    const p = plan([lv('TK-1', 2), lv('TK-2', 4), lv('TK-3', 3)], [w('h', 'H'), w('l', 'L'), w('m', 'M')])
    expect(Object.fromEntries(p.assignments.map((a) => [a.worker, a.taskId]))).toEqual({ h: 'TK-1', l: 'TK-2', m: 'TK-3' })
  })
  it('同一档位内空闲最久的先挑', () => {
    const p = plan([lv('TK-1', 3, 'P0'), lv('TK-2', 3, 'P2')], [w('a', 'M', { idleSince: 200 }), w('b', 'M', { idleSince: 100 })])
    expect(p.assignments.map((a) => `${a.worker}:${a.taskId}`)).toEqual(['b:TK-1', 'a:TK-2'])
  })
  it('忙碌 / 待重启 / 暂不可用的 worker 不接单；休眠的可以', () => {
    const tasks = [task('TK-9', { status: 'in_progress', assignee: 'busy' }), lv('TK-1', 5)]
    const p = plan(tasks, [w('busy', 'L'), w('stale', 'L', { stale: true }), w('un', 'L', { unavailable: true }), w('sleep', 'L', { status: 'dormant' })])
    expect(p.assignments.map((a) => a.worker)).toEqual(['sleep'])
  })
  it('没有预留名额：3 个 M 可以同时做 3 个 3 级任务', () => {
    const p = plan([lv('TK-1', 3), lv('TK-2', 3), lv('TK-3', 3)], [w('a', 'M'), w('b', 'M'), w('c', 'M')])
    expect(p.assignments).toHaveLength(3)
  })
  it('maxConcurrent 限制同时执行数（含已在执行的）', () => {
    const tasks = [task('TK-9', { status: 'in_progress', assignee: 'a' }), lv('TK-1', 5), lv('TK-2', 5)]
    const p = plan(tasks, [w('a', 'L'), w('b', 'L'), w('c', 'L')], 2)
    expect(p.assignments).toHaveLength(1)
    expect(p.waits['TK-2']).toContain('并发上限')
  })
})

describe('planDispatch：原负责人亲和', () => {
  const released = (ago: number, level: TaskLevel = 5): Partial<Task> => ({ lastAssignee: 'o', unassignedAt: new Date(NOW - ago).toISOString(), level })
  it('原负责人空闲：派给它（即使同档有人空闲更久）', () => {
    const p = plan([task('TK-1', released(1000))], [w('x', 'L', { idleSince: 1 }), w('o', 'L', { idleSince: 99 })])
    expect(p.assignments[0].worker).toBe('o')
    expect(p.assignments[0].text).toContain('原负责人')
  })
  it('原负责人在忙：最多等 15 分钟，之后改派', () => {
    const busy = task('TK-9', { status: 'in_progress', assignee: 'o' })
    const early = plan([busy, task('TK-1', released(60_000))], [w('o', 'L'), w('x', 'L')])
    expect(early.assignments).toEqual([])
    expect(early.waits['TK-1']).toContain('原负责人')
    const late = plan([busy, task('TK-1', released(AFFINITY_WAIT_MS + 1000))], [w('o', 'L'), w('x', 'L')])
    expect(late.assignments[0].worker).toBe('x')
  })
  it('原负责人做不了新级别（升级到 1 级后的 M）：亲和失效，直接派给 H', () => {
    const t = task('TK-1', { lastAssignee: 'o', unassignedAt: new Date(NOW - 1000).toISOString(), level: 1 })
    const p = plan([task('TK-9', { status: 'in_progress', assignee: 'o' }), t], [w('o', 'M'), w('h', 'H')])
    expect(p.assignments[0].worker).toBe('h')
  })
})

describe('planDispatch：不可派任务的等待原因', () => {
  it('依赖 / 暂停 / 阶段', () => {
    const tasks = [task('TK-1', { status: 'in_progress', assignee: 'a' }), task('TK-2', { dependsOn: ['TK-1'] }), task('TK-3', { notBefore: new Date(NOW + 3600_000).toISOString() }), task('TK-4', { phase: 'P-2' })]
    const p = planDispatch({ now: NOW, tasks, phases: [{ id: 'P-2', status: 'planned' }], workers: [w('b', 'M')] })
    expect(p.assignments).toEqual([])
    expect(p.waits['TK-2']).toContain('TK-1')
    expect(p.waits['TK-3']).toContain('暂停')
    expect(p.waits['TK-4']).toContain('P-2')
  })
  it('能做该级别的 worker 都在限额中：显示限额原因', () => {
    const p = plan([lv('TK-1', 5)], [w('l', 'L', { limited: '限额中，18:00 重置' }), w('m', 'M')])
    expect(p.waits['TK-1']).toBe('限额中，18:00 重置')
  })
})

describe('planDispatch：临时禁用的 worker（TK-215）', () => {
  it('被禁用的 worker 不接单；够格的都被禁用时给出专门的等待原因', () => {
    const p = plan([lv('TK-1', 5)], [w('a', 'L', { disabled: true })])
    expect(p.assignments).toEqual([])
    expect(p.waits['TK-1']).toBe('够格的 worker 都已禁用')
    // 只有 H 被禁用、剩下的做不了 1 级
    expect(plan([lv('TK-1', 1)], [w('h', 'H', { disabled: true }), w('l', 'L')]).waits['TK-1']).toBe('够格的 worker 都已禁用')
    // 没有能做的被禁用：仍是普通原因
    expect(plan([lv('TK-1', 1)], [w('l', 'L')]).waits['TK-1']).not.toContain('禁用')
  })
  it('原负责人被禁用：不再等它（亲和失效），直接改派', () => {
    const t = lv('TK-1', 5, 'P1', { lastAssignee: 'o', unassignedAt: new Date(NOW - 1000).toISOString() })
    expect(plan([t], [w('o', 'L', { disabled: true }), w('x', 'L')]).assignments[0].worker).toBe('x')
  })
})
