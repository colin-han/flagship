import { describe, expect, it } from 'vitest'
import { AFFINITY_WAIT_MS, CNY_PER_USD, canDo, isRunMode, MODE_TIER_LEVELS, modeRangesText, RUN_MODES, tierLevelsText, tiersFor, type RunMode, compareForTier, inferTier, legacyLevel, levelOf, normalizeTier, planDispatch, unitPriceUsd, workerModel, workerTier, type DispatchWorkerState, type TaskLevel, type WorkerTier } from '../../src/shared/dispatchRules'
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

describe('运行模式（TK-365）：三种模式的完整可做级别矩阵', () => {
  const can = (t: WorkerTier, mode: RunMode): number[] => ([1, 2, 3, 4, 5] as const).filter((l) => canDo(t, l, mode))
  const MATRIX: Record<RunMode, Record<WorkerTier, number[]>> = {
    default: { H: [1, 2], M: [2, 3, 4], L: [4, 5] },
    poor: { H: [1], M: [2, 3], L: [4, 5] },
    efficiency: { H: [1, 2], M: [2, 3, 4, 5], L: [4, 5] }
  }
  for (const mode of RUN_MODES) {
    it(`${mode}：3 档位 × 5 级别`, () => {
      for (const t of ['H', 'M', 'L'] as const) expect(can(t, mode)).toEqual(MATRIX[mode][t])
    })
  }
  it('省略 mode = 默认模式；每种模式下 1–5 级都有档位可接', () => {
    expect(canDo('M', 5)).toBe(false)
    expect(canDo('H', 2)).toBe(true)
    for (const mode of RUN_MODES) for (const l of [1, 2, 3, 4, 5] as const) expect(tiersFor(l, mode).length).toBeGreaterThan(0)
    expect(MODE_TIER_LEVELS.poor.H).toEqual([1])
  })
  it('文案：tierLevelsText / modeRangesText / isRunMode', () => {
    expect(tierLevelsText('H', 'poor')).toBe('1')
    expect(tierLevelsText('M', 'efficiency')).toBe('2–5')
    expect(modeRangesText('default')).toBe('H 1–2 级、M 2–4 级、L 4–5 级')
    expect(modeRangesText('poor')).toBe('H 1 级、M 2–3 级、L 4–5 级')
    expect(isRunMode('poor')).toBe(true)
    expect(isRunMode('x')).toBe(false)
  })
  const planMode = (mode: RunMode, tasks: Task[], workers: DispatchWorkerState[]) => planDispatch({ now: NOW, tasks, workers, mode })
  it('贫穷：H 不接 2 级（2 级只给 M），5 级只给 L', () => {
    const p = planMode('poor', [lv('TK-1', 2), lv('TK-2', 1)], [w('h', 'H'), w('m', 'M')])
    expect(Object.fromEntries(p.assignments.map((a) => [a.taskId, a.worker]))).toEqual({ 'TK-1': 'm', 'TK-2': 'h' })
    const p2 = planMode('poor', [lv('TK-3', 2)], [w('h', 'H')])
    expect(p2.assignments).toEqual([])
    expect(p2.waits['TK-3']).toContain('需要 M 档')
  })
  it('效率：M 可接 5 级；默认模式下 5 级只给 L（M 空闲也等）', () => {
    const eff = planMode('efficiency', [lv('TK-1', 5)], [w('m', 'M')])
    expect(eff.assignments.map((a) => a.worker)).toEqual(['m'])
    const def = planMode('default', [lv('TK-1', 5)], [w('m', 'M')])
    expect(def.assignments).toEqual([])
    expect(def.waits['TK-1']).toContain('L 档')
  })
  it('切换模式：同一批任务与 worker，下一轮按新规则派；执行中的任务不受影响', () => {
    const tasks = [lv('TK-1', 5), lv('TK-9', 2, 'P1', { status: 'in_progress', assignee: 'h' })]
    const before = planMode('default', tasks, [w('h', 'H', { status: 'busy' }), w('m', 'M')])
    expect(before.assignments).toEqual([])
    const after = planMode('efficiency', tasks, [w('h', 'H', { status: 'busy' }), w('m', 'M')])
    expect(after.assignments.map((a) => `${a.taskId}→${a.worker}`)).toEqual(['TK-1→m'])
    // 切到贫穷：H 正执行的 2 级任务（本模式下 H 本不能接）仍是它的，不被收回，也不重新派
    const poor = planMode('poor', tasks, [w('h', 'H', { status: 'busy' }), w('m', 'M')])
    expect(poor.assignments).toEqual([])
    expect(tasks[1]?.assignee).toBe('h')
  })
  it('亲和按当前模式判断：原负责人在新模式下不够格就不再等它', () => {
    const t = lv('TK-1', 2, 'P1', { lastAssignee: 'h', unassignedAt: new Date(NOW - 60_000).toISOString() })
    const wait = planMode('default', [t], [w('h', 'H', { status: 'busy' }), w('m', 'M')])
    expect(wait.waits['TK-1']).toContain('等原负责人')
    const poor = planMode('poor', [t], [w('h', 'H', { status: 'busy' }), w('m', 'M')])
    expect(poor.assignments.map((a) => a.worker)).toEqual(['m'])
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

describe('planDispatch：多个空闲 worker 的轮序（便宜优先：L → M → H，TK-263）', () => {
  const who = (p: ReturnType<typeof plan>): string[] => p.assignments.map((a) => `${a.worker}:${a.taskId}`)
  it('2 级任务 H、M 都空闲时给 M，H 不接', () => {
    const p = plan([lv('TK-1', 2)], [w('h', 'H'), w('m', 'M')])
    expect(who(p)).toEqual(['m:TK-1'])
    expect(p.assignments[0].text).toBe('TK-1（2 级）→ m（M 档，比 H 便宜）')
  })
  it('4 级任务 M、L 都空闲时给 L', () => {
    const p = plan([lv('TK-1', 4)], [w('m', 'M'), w('l', 'L')])
    expect(who(p)).toEqual(['l:TK-1'])
    expect(p.assignments[0].text).toBe('TK-1（4 级）→ l（L 档，比 M 便宜）')
  })
  it('只有 H 空闲时 2 级仍派给 H（没有更便宜的就不写「便宜」）', () => {
    const p = plan([lv('TK-1', 2)], [w('h', 'H')])
    expect(who(p)).toEqual(['h:TK-1'])
    expect(p.assignments[0].text).toBe('TK-1（2 级）→ h（H 档）')
  })
  it('1 级只有 H 能做：即使有便宜的空闲也派给 H，且不写「便宜」', () => {
    const p = plan([lv('TK-1', 1)], [w('l', 'L'), w('m', 'M'), w('h', 'H')])
    expect(who(p)).toEqual(['h:TK-1'])
    expect(p.assignments[0].text).not.toContain('便宜')
  })
  it('同档不同单价：先挑单价低的；没有价格的排同档最后；单价相同空闲最久的先', () => {
    const tasks = [lv('TK-1', 3, 'P0'), lv('TK-2', 3, 'P1'), lv('TK-3', 3, 'P2')]
    const p = plan(tasks, [w('none', 'M', { idleSince: 1 }), w('dear', 'M', { unitPrice: 12, idleSince: 1 }), w('cheap', 'M', { unitPrice: 2, idleSince: 99 })])
    expect(who(p)).toEqual(['cheap:TK-1', 'dear:TK-2', 'none:TK-3'])
    expect(p.assignments[0].text).toBe('TK-1（3 级）→ cheap（M 档，同档单价更低）')
    const tie = plan([lv('TK-1', 3), lv('TK-2', 3)], [w('late', 'M', { unitPrice: 5, idleSince: 200 }), w('early', 'M', { unitPrice: 5, idleSince: 100 })])
    expect(who(tie)).toEqual(['early:TK-1', 'late:TK-2'])
    expect(tie.assignments[0].text).toBe('TK-1（3 级）→ early（M 档）')
  })
  it('亲和优先于价格：原负责人 H 空闲且能做 2 级时仍派给它，不按价格挑 M', () => {
    const t = task('TK-1', { level: 2, lastAssignee: 'oh', unassignedAt: new Date(NOW - 1000).toISOString() })
    const p = plan([t], [w('m', 'M', { unitPrice: 1 }), w('oh', 'H', { unitPrice: 30 })])
    expect(who(p)).toEqual(['oh:TK-1'])
    expect(p.assignments[0].text).toContain('原负责人')
  })
  it('各 worker 仍按 D-40 偏好挑：L 先拿 5 级、M 看优先级、H 拿 1 级；共享级别不被偏好占用', () => {
    // 顺序 L → M → H：L 拿 5 级（TK-4），M 拿剩下里优先级最高的（TK-1，2 级 P0），H 拿 1 级（TK-2）
    const tasks = [lv('TK-1', 2, 'P0'), lv('TK-2', 1, 'P2'), lv('TK-3', 4, 'P0'), lv('TK-4', 5, 'P2')]
    const p = plan(tasks, [w('m', 'M'), w('l', 'L'), w('h', 'H')])
    expect(who(p)).toEqual(['l:TK-4', 'm:TK-1', 'h:TK-2'])
    expect(p.waits['TK-3']).toBe('需要 M 或 L 档（4 级），M / L 都在忙')
  })
  it('H 没有 1 级时拿 2 级（M 已被占用）；L 没有 5 级时拿 4 级', () => {
    const p = plan([lv('TK-1', 2), lv('TK-2', 4), lv('TK-3', 3)], [w('h', 'H'), w('l', 'L'), w('m', 'M')])
    // L 先拿 4 级（TK-2），M 在剩下里拿优先级 / 创建最早的 TK-1（2 级），TK-3 是 3 级 H 做不了
    expect(Object.fromEntries(p.assignments.map((a) => [a.worker, a.taskId]))).toEqual({ l: 'TK-2', m: 'TK-1' })
    expect(p.waits['TK-3']).toBe('需要 M 档（3 级），M 都在忙')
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
    expect(p.waits['TK-3']).toContain('到今天')
    expect(p.waits['TK-4']).toContain('P-2')
  })
  it('能做该级别的 worker 都在限额中：显示限额原因', () => {
    const p = plan([lv('TK-1', 5)], [w('l', 'L', { limited: '限额中，18:00 重置' }), w('m', 'M')])
    expect(p.waits['TK-1']).toBe('限额中，18:00 重置')
    expect(p.kinds['TK-1']).toBe('quota')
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

describe('模型单价与实际模型（TK-263）', () => {
  it('单价 = 输入 + 输出（美元 / 百万 token）；人民币按固定汇率折算；没有价格为 undefined', () => {
    expect(unitPriceUsd({ input: 2, output: 10 })).toBe(12)
    expect(unitPriceUsd({ input: 8, output: 28, currency: 'CNY' })).toBeCloseTo(36 / CNY_PER_USD)
    expect(unitPriceUsd(undefined)).toBeUndefined()
  })
  it('workerModel：别名经 profile 的 ANTHROPIC_DEFAULT_*_MODEL 映射；没有映射用配置里的模型', () => {
    expect(workerModel({ model: 'sonnet' }, { ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7' })).toBe('glm-4.7')
    expect(workerModel({ model: 'sonnet[1m]' }, { ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3' })).toBe('glm-5.3')
    expect(workerModel({ model: 'sonnet' })).toBe('sonnet')
    expect(workerModel({ model: 'claude-opus-5-5' }, { ANTHROPIC_DEFAULT_OPUS_MODEL: 'x' })).toBe('claude-opus-5-5')
  })
})

describe('父任务与子任务', () => {
  const main = (o: Partial<Task> = {}): Task => lv('TK-1', 2, 'P1', { main: { tentative: false }, ...o })
  const sub = (id: string, o: Partial<Task> = {}): Task => lv(id, 2, 'P1', { parentId: 'TK-1', ...o })

  it('父任务等子任务全部完成；父任务自己的依赖没满足时子任务也等', () => {
    expect(plan([main()], [w('a', 'H')]).waits['TK-1']).toBe('还没有子任务，等 Architect 拆分')
    const r = plan([main(), sub('TK-2', { status: 'merged' }), sub('TK-3')], [w('a', 'H'), w('b', 'H')])
    expect([r.waits['TK-1'], r.assignments.map((x) => x.taskId)]).toEqual(['等子任务完成（1/2）', ['TK-3']])
    const held = plan([main({ dependsOn: ['TK-9'] }), sub('TK-3'), lv('TK-9', 1, 'P1', { status: 'in_progress', assignee: 'x' })], [w('a', 'H')])
    expect(held.waits['TK-3']).toContain('TK-9')
  })

  it('验收优先派给没做过子任务的；只剩做过的，或别人都接了别的任务时照常派', () => {
    const done = sub('TK-2', { status: 'merged', assignee: 'a' })
    expect(plan([main(), done], [w('a', 'H', { idleSince: 1 }), w('b', 'H', { idleSince: 2 })]).assignments).toMatchObject([{ taskId: 'TK-1', worker: 'b' }])
    expect(plan([main({ lastAssignee: 'a' }), done], [w('a', 'H'), w('b', 'H')]).assignments).toMatchObject([{ taskId: 'TK-1', worker: 'b' }])
    expect(plan([main(), done], [w('a', 'H')]).assignments).toMatchObject([{ taskId: 'TK-1', worker: 'a' }])
    const urgent = lv('TK-8', 2, 'P0')
    expect(plan([main(), done, urgent], [w('a', 'H', { idleSince: 2 }), w('b', 'H', { idleSince: 1 })]).assignments).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: 'TK-8', worker: 'b' }), expect.objectContaining({ taskId: 'TK-1', worker: 'a' })]))
  })
})
