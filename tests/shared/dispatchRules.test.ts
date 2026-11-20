import { describe, expect, it } from 'vitest'
import { AFFINITY_WAIT_MS, inferTier, isFastLane, minTier, planDispatch, workerTier, type DispatchWorkerState, type WorkerTier } from '../../src/shared/dispatchRules'
import type { Task } from '../../src/shared/types'

const NOW = Date.parse('2026-01-01T12:00:00Z')
const task = (id: string, o: Partial<Task> = {}): Task =>
  ({ id, title: id, status: 'todo', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', complexity: 'medium', clarity: 'clear', ...o }) as Task
const w = (name: string, tier: WorkerTier, o: Partial<DispatchWorkerState> = {}): DispatchWorkerState => ({ name, tier, status: 'idle', ...o })
const plan = (tasks: Task[], workers: DispatchWorkerState[], maxConcurrent?: number) => planDispatch({ now: NOW, tasks, workers, ...(maxConcurrent ? { maxConcurrent } : {}) })

describe('档位推断 / 最低档位矩阵', () => {
  it('按模型名推断；手动设置优先；profile 映射别名', () => {
    expect(inferTier('haiku')).toBe('economy')
    expect(inferTier('glm-4.7')).toBe('economy')
    expect(inferTier('opus')).toBe('strong')
    expect(inferTier('fable')).toBe('strong')
    expect(inferTier('sonnet')).toBe('standard')
    expect(inferTier('mystery')).toBe('standard')
    expect(workerTier({ model: 'haiku', tier: 'strong' })).toBe('strong')
    expect(workerTier({ model: 'sonnet' }, { ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7' })).toBe('economy')
    expect(workerTier({ model: 'opus[1m]' }, {})).toBe('strong')
  })
  it('复杂度 × 确定性 → 最低档位', () => {
    expect(minTier({ complexity: 'low', clarity: 'clear' })).toBe('economy')
    expect(minTier({ complexity: 'low', clarity: 'judgment' })).toBe('standard')
    expect(minTier({ complexity: 'medium', clarity: 'clear' })).toBe('standard')
    expect(minTier({ complexity: 'medium', clarity: 'judgment' })).toBe('strong')
    expect(minTier({ complexity: 'high', clarity: 'clear' })).toBe('strong')
    expect(minTier({ complexity: 'high', clarity: 'judgment' })).toBe('strong')
  })
  it('快速通道：P0，或 expedite 且 low', () => {
    expect(isFastLane({ priority: 'P0' })).toBe(true)
    expect(isFastLane({ priority: 'P1', expedite: true, complexity: 'low' })).toBe(true)
    expect(isFastLane({ priority: 'P1', expedite: true, complexity: 'medium' })).toBe(false)
    expect(isFastLane({ priority: 'P1' })).toBe(false)
  })
})

describe('planDispatch：档位匹配', () => {
  it('low+clear 派给经济档（刚好够格，不借用更高档）', () => {
    const p = plan([task('TK-1', { complexity: 'low', clarity: 'clear' })], [w('s', 'strong'), w('e', 'economy'), w('m', 'standard')])
    expect(p.assignments.map((a) => a.worker)).toEqual(['e'])
    expect(p.assignments[0].text).toContain('刚好够格')
  })
  it('没有够格的 worker 时等待并给出原因；低档 worker 不接高档任务', () => {
    const p = plan([task('TK-1', { complexity: 'high' })], [w('e', 'economy'), w('m', 'standard')])
    expect(p.assignments).toEqual([])
    expect(p.waits['TK-1']).toContain('强')
  })
  it('档位不足时借用更高档位；同档位按空闲最久', () => {
    const borrow = plan([task('TK-1', { complexity: 'low', clarity: 'clear' })], [w('s', 'strong')])
    expect(borrow.assignments[0].text).toContain('借用更高档位')
    const idle = plan([task('TK-1')], [w('a', 'standard', { idleSince: 200 }), w('b', 'standard', { idleSince: 100 })])
    expect(idle.assignments[0].worker).toBe('b')
  })
  it('忙碌 / 待重启 / 暂不可用的 worker 不接单；休眠的可以', () => {
    const tasks = [task('TK-9', { status: 'in_progress', assignee: 'busy' }), task('TK-1', { complexity: 'low' })]
    const p = plan(tasks, [w('busy', 'economy'), w('stale', 'economy', { stale: true }), w('un', 'economy', { unavailable: true }), w('sleep', 'economy', { status: 'dormant' })])
    expect(p.assignments.map((a) => a.worker)).toEqual(['sleep'])
  })
})

describe('planDispatch：顺序、预留名额与并发上限', () => {
  it('P0 → 快速通道 → P1 → P2，同级按任务号', () => {
    const tasks = [task('TK-1', { priority: 'P2', complexity: 'low' }), task('TK-2', { complexity: 'low' }), task('TK-3', { complexity: 'low', expedite: true }), task('TK-4', { priority: 'P0', complexity: 'low' })]
    expect(plan(tasks, [w('a', 'economy'), w('b', 'economy'), w('c', 'economy'), w('d', 'economy')]).assignments.map((a) => a.taskId)).toEqual(['TK-4', 'TK-3', 'TK-2', 'TK-1'])
  })
  it('3 个 worker：3 个 medium 普通任务只派 2 个，第 3 个等预留名额；expedite+low 可用第三个名额', () => {
    const three = plan([task('TK-1'), task('TK-2'), task('TK-3')], [w('a', 'standard'), w('b', 'standard'), w('c', 'standard')])
    expect(three.assignments.map((a) => a.taskId)).toEqual(['TK-1', 'TK-2'])
    expect(three.waits['TK-3']).toContain('预留名额')
    const tasks = [task('TK-1'), task('TK-2'), task('TK-3'), task('TK-4', { complexity: 'low', expedite: true })]
    const p = plan(tasks, [w('a', 'standard'), w('b', 'standard'), w('c', 'standard')])
    expect(p.assignments.map((a) => a.taskId).sort()).toEqual(['TK-1', 'TK-2', 'TK-4'])
    expect(p.waits['TK-3']).toBeDefined() // 快速通道先占一个名额，普通任务只剩 N-1 减去已占用
  })
  it('low 普通任务可以用满全部名额', () => {
    const tasks = [task('TK-1', { complexity: 'low' }), task('TK-2', { complexity: 'low' }), task('TK-3', { complexity: 'low' })]
    expect(plan(tasks, [w('a', 'economy'), w('b', 'economy'), w('c', 'economy')]).assignments).toHaveLength(3)
  })
  it('只有 1 个 worker 时没有预留', () => {
    expect(plan([task('TK-1')], [w('a', 'standard')]).assignments).toHaveLength(1)
  })
  it('maxConcurrent 限制同时执行数（含已在执行的）', () => {
    const tasks = [task('TK-9', { status: 'in_progress', assignee: 'a' }), task('TK-1', { complexity: 'low' }), task('TK-2', { complexity: 'low' })]
    const p = plan(tasks, [w('a', 'economy'), w('b', 'economy'), w('c', 'economy')], 2)
    expect(p.assignments).toHaveLength(1)
    expect(p.waits['TK-2']).toContain('并发上限')
  })
})

describe('planDispatch：原负责人亲和', () => {
  const released = (ago: number): Partial<Task> => ({ lastAssignee: 'o', unassignedAt: new Date(NOW - ago).toISOString(), complexity: 'low' })
  it('原负责人空闲：派给它', () => {
    expect(plan([task('TK-1', released(1000))], [w('x', 'economy', { idleSince: 1 }), w('o', 'economy', { idleSince: 99 })]).assignments[0].worker).toBe('o')
  })
  it('原负责人在忙：最多等 15 分钟，之后改派', () => {
    const busy = task('TK-9', { status: 'in_progress', assignee: 'o' })
    const early = plan([busy, task('TK-1', released(60_000))], [w('o', 'economy'), w('x', 'economy')])
    expect(early.assignments).toEqual([])
    expect(early.waits['TK-1']).toContain('原负责人')
    const late = plan([busy, task('TK-1', released(AFFINITY_WAIT_MS + 1000))], [w('o', 'economy'), w('x', 'economy')])
    expect(late.assignments[0].worker).toBe('x')
  })
})

describe('planDispatch：不可派任务的等待原因', () => {
  it('依赖 / 暂停 / 阶段', () => {
    const tasks = [task('TK-1', { status: 'in_progress', assignee: 'a' }), task('TK-2', { dependsOn: ['TK-1'] }), task('TK-3', { notBefore: new Date(NOW + 3600_000).toISOString() }), task('TK-4', { phase: 'P-2' })]
    const p = planDispatch({ now: NOW, tasks, phases: [{ id: 'P-2', status: 'planned' }], workers: [w('b', 'strong')] })
    expect(p.assignments).toEqual([])
    expect(p.waits['TK-2']).toContain('TK-1')
    expect(p.waits['TK-3']).toContain('暂停')
    expect(p.waits['TK-4']).toContain('P-2')
  })
})

describe('planDispatch：临时禁用的 worker（TK-215）', () => {
  it('被禁用的 worker 不接单；够格的都被禁用时给出专门的等待原因', () => {
    const p = plan([task('TK-1', { complexity: 'low' })], [w('a', 'economy', { disabled: true })])
    expect(p.assignments).toEqual([])
    expect(p.waits['TK-1']).toBe('够格的 worker 都已禁用')
    // 只有强档被禁用、剩下的不够格
    const strong = plan([task('TK-1', { complexity: 'high' })], [w('s', 'strong', { disabled: true }), w('e', 'economy')])
    expect(strong.waits['TK-1']).toBe('够格的 worker 都已禁用')
    // 没有更高档的被禁用：仍是普通原因
    expect(plan([task('TK-1', { complexity: 'high' })], [w('e', 'economy')]).waits['TK-1']).not.toContain('禁用')
  })
  it('预留名额的 N 按未禁用的 worker 数计算：3 个禁用 1 个 → N=2，只有 1 个名额做普通任务', () => {
    const workers = [w('a', 'standard'), w('b', 'standard'), w('c', 'standard', { disabled: true })]
    const p = plan([task('TK-1'), task('TK-2'), task('TK-3', { complexity: 'low', expedite: true })], workers)
    expect(p.assignments.map((a) => a.taskId).sort()).toEqual(['TK-1', 'TK-3'])
    expect(p.waits['TK-2']).toBeDefined() // 未禁用 2 个 → 并发上限 2，已被 TK-1 与快速通道占满
  })
  it('原负责人被禁用：不再等它（亲和失效），直接改派', () => {
    const t = task('TK-1', { complexity: 'low', lastAssignee: 'o', unassignedAt: new Date(NOW - 1000).toISOString() })
    expect(plan([t], [w('o', 'economy', { disabled: true }), w('x', 'economy')]).assignments[0].worker).toBe('x')
  })
})
