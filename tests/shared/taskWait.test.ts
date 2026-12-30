import { describe, expect, it } from 'vitest'
import { queueTextOf, taskWaitOf, WAITING_LABEL, type WaitContext } from '../../src/shared/taskWait'
import { notReadyReason } from '../../src/shared/dispatchRules'
import type { ConditionView } from '../../src/shared/conditionResources'
import type { MutexView } from '../../src/shared/mutexResources'
import type { ExclusiveRequest, ResourceDef, ResourceLockState, ResourceSnapshot } from '../../src/shared/resources'
import type { Discussion, Phase, Task } from '../../src/shared/types'

/** 2026-11-17 12:00（本机时区） */
const NOW = new Date(2026, 10, 17, 12, 0).getTime()
const iso = (h: number, day = 17): string => new Date(2026, 10, day, h, 0).toISOString()
const task = (id: string, status: Task['status'] = 'todo', o: Partial<Task> = {}): Task => ({ id, title: id, status, priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', level: 3, ...o }) as Task
const disc = (id: string, status: Discussion['status']): Pick<Discussion, 'id' | 'status'> => ({ id, status })
const phase = (id: string, status: Phase['status']): Pick<Phase, 'id' | 'status'> => ({ id, status })

const DEF: ResourceDef = { id: 'local:compute', host: 'local', kind: 'compute', name: '本机计算资源', exclusiveWindows: [{ start: '20:00', end: '08:00' }], preemptGraceMin: 10, expiryWarnMin: 30 }
const req = (o: Partial<ExclusiveRequest> = {}): ExclusiveRequest => ({ id: 'XR-1', resource: 'local:compute', project: 'demo', task: 'TK-1', order: 0, batch: 'XR-1', reason: 'r', status: 'pending', requestedAt: '', ...o })
const snap = (o: { state?: Partial<ResourceLockState>; requests?: ExclusiveRequest[]; mutexes?: MutexView[]; conditions?: ConditionView[]; def?: Partial<ResourceDef> } = {}): ResourceSnapshot => ({
  resources: [{ ...DEF, ...o.def }],
  states: [{ resource: 'local:compute', phase: 'shared', ...o.state }],
  requests: o.requests ?? [],
  history: [],
  mutexes: o.mutexes ?? [],
  conditions: o.conditions ?? []
})
const mutex = (o: Partial<MutexView> = {}): MutexView => ({ id: 'MX-1', host: 'local', kind: 'mutex', name: '本地栈', usage: '', remindAfterMin: 120, queue: [], ...o })
const holder = (id: string, project = 'demo'): MutexView['holder'] => ({ resource: 'MX-1', project, task: id, worker: 'w', acquiredAt: '' })
const queued = (id: string, pos: number): MutexView['queue'][number] => ({ resource: 'MX-1', project: 'demo', task: id, cls: 2, priority: 'P1', pos, enqueuedAt: '' })
const cond = (o: Partial<ConditionView> = {}): ConditionView => ({ id: 'CD-1', host: 'local', kind: 'condition', name: 'VPN', intervalSec: 60, script: 'true', status: 'unavailable', checking: true, waiting: [], ...o })
const EXCLUSIVE = [{ resource: 'local:compute', mode: 'exclusive' as const }]
const MX = [{ resource: 'MX-1', mode: 'exclusive' as const }]
const CD = [{ resource: 'CD-1', mode: 'shared' as const }]

const wait = (t: Task, o: Partial<WaitContext> = {}): ReturnType<typeof taskWaitOf> => taskWaitOf(t, { now: NOW, project: 'demo', tasks: [t, ...(o.tasks ?? [])], discussions: [], phases: [], resources: snap(), ...(({ tasks, ...rest }) => (void tasks, rest))(o) })
/** 每一项：[文字, 能不能跳过, 要不要用户处理] */
const rows = (w: ReturnType<typeof taskWaitOf>): unknown[] => (w?.items ?? []).map((i) => [i.text, i.skip, i.needsUser === true])

describe('待派单与等待中', () => {
  it('没有未满足的条件就是待派单，排队原因另外说明', () => {
    const t = task('TK-1')
    expect(wait(t)).toBeUndefined()
    expect(wait(t, { dispatch: { text: '需要 M 档（3 级），M 都在忙', kind: 'queue' } })).toBeUndefined()
    expect(queueTextOf(t, { text: '需要 M 档（3 级），M 都在忙', kind: 'queue' })).toBe('需要 M 档（3 级），M 都在忙')
    expect(queueTextOf(t, undefined)).toBe('等待派单')
    // 上一轮派单留下的旧原因（条件刚解除）不再显示
    expect(queueTextOf(t, { text: '到今天 18:00', kind: 'notReady' })).toBe('等待派单')
    expect(queueTextOf(task('TK-1', 'in_progress'), undefined)).toBeUndefined()
  })

  it('只有 todo 和 blocked 会等待', () => {
    for (const s of ['in_progress', 'review', 'rejected', 'merged', 'done', 'cancelled'] as const) expect(wait(task('TK-1', s, { notBefore: iso(18) })), s).toBeUndefined()
    expect(WAITING_LABEL).toBe('等待中')
  })

  it('曾经暂停、时间已到的是待派单', () => {
    expect(wait(task('TK-1', 'todo', { pausedReason: 'p', notBefore: iso(11) }))).toBeUndefined()
    expect(wait(task('TK-1', 'todo', { pausedReason: '升级难度：x' }))).toBeUndefined()
  })
})

describe('每一种等待', () => {
  it('某个时间：直接开始，带暂停原因与恢复时间', () => {
    const w = wait(task('TK-1', 'todo', { pausedReason: '等夜里', notBefore: iso(18) }))
    expect(rows(w)).toEqual([['到今天 18:00', 'direct', false]])
    expect(w?.items[0]).toMatchObject({ kind: 'time', note: '等夜里' })
    expect(w?.startNow).toBe('direct')
  })

  it('每天的时段：直接开始，写明下次开始时间；跳过期间不算等待', () => {
    const w = wait(task('TK-1', 'todo', { schedule: { window: '18:00-09:00' } }))
    expect(rows(w)).toEqual([['到今天 18:00（每天时段 18:00–09:00）', 'direct', false]])
    expect(wait(task('TK-1', 'todo', { schedule: { window: '18:00-09:00', skipUntil: iso(18) } }))).toBeUndefined()
  })

  it('阶段未开始：直接开始；放行过这个阶段的任务不再等', () => {
    const phases = [phase('P-2', 'planned')]
    expect(rows(wait(task('TK-1', 'todo', { phase: 'P-2' }), { phases }))).toEqual([['等阶段 P-2 开始', 'direct', false]])
    expect(wait(task('TK-1', 'todo', { phase: 'P-2', phaseReleased: 'P-2' }), { phases })).toBeUndefined()
    expect(wait(task('TK-1', 'todo', { phase: 'P-2', phaseReleased: 'P-1' }), { phases })).toBeDefined()
  })

  it('讨论没定论：确认后开始；等你回答的标出来，关闭的写明；定论的不再列', () => {
    const t = task('TK-1', 'blocked', { blockedOn: { discussions: ['D-1', 'D-2', 'D-3', 'D-4'] } })
    const w = wait(t, { discussions: [disc('D-1', 'discussing'), disc('D-2', 'needs-user'), disc('D-3', 'closed'), disc('D-4', 'settled')] })
    expect(rows(w)).toEqual([
      ['等你回答 D-2', 'confirm', true],
      ['等 D-1 定论', 'confirm', false],
      ['D-3 已关闭，等 Architect 处理', 'confirm', false]
    ])
    expect(w?.startNow).toBe('confirm')
  })

  it('写了原因的事：确认后开始', () => {
    expect(rows(wait(task('TK-1', 'blocked', { blockedOn: { reason: '等外部结论' } })))).toEqual([['等外部结论', 'confirm', false]])
    expect(rows(wait(task('TK-1', 'blocked', { blockedOn: { reason: '接口没给' } })))).toEqual([['等：接口没给', 'confirm', false]])
  })

  it('前面的任务没完成：不能跳过，每个任务一项并能打开；取消的交给 Architect', () => {
    const t = task('TK-1', 'blocked', { dependsOn: ['TK-2', 'TK-3', 'TK-4', 'TK-9'] })
    const w = wait(t, { tasks: [task('TK-2', 'in_progress'), task('TK-3', 'cancelled'), task('TK-4', 'merged')] })
    expect(rows(w)).toEqual([
      ['等 TK-2 合并', 'never', false],
      ['TK-9 不存在，等 Architect 处理', 'never', false],
      ['依赖的 TK-3 已取消，等 Architect 处理', 'never', false]
    ])
    expect(w?.items[0].ref).toBe('TK-2')
    expect(w?.startNow).toBe('blocked')
  })

  it('子任务等主任务的依赖；主任务等子任务', () => {
    const main = task('TK-5', 'todo', { main: { tentative: false }, dependsOn: ['TK-2'] })
    expect(rows(wait(task('TK-6', 'todo', { parentId: 'TK-5' }), { tasks: [main, task('TK-2')] }))).toEqual([['等 TK-2 合并（主任务 TK-5 的依赖）', 'never', false]])
    const m = task('TK-5', 'todo', { main: { tentative: false } })
    expect(rows(wait(m, { tasks: [task('TK-6', 'merged', { parentId: 'TK-5' }), task('TK-7', 'todo', { parentId: 'TK-5' })] }))).toEqual([['等子任务完成（1/2）', 'never', false]])
    expect(rows(wait(m))).toEqual([['还没有子任务，等 Architect 拆分', 'never', false]])
  })

  it('独占：等你批准、排队、没提交、被拒绝；拿到后不再等', () => {
    const t = task('TK-1', 'todo', { resources: EXCLUSIVE })
    const of = (r?: ExclusiveRequest, state?: Partial<ResourceLockState>): unknown[] => rows(wait(t, { resources: snap({ requests: r ? [r] : [], state }) }))
    expect(of(req())).toEqual([['等你批准独占（XR-1）', 'never', true]])
    expect(of(req({ status: 'approved' }))).toEqual([['等本机独占（XR-1 已批准，等 11/17 20:00 起的可独占期）', 'never', false]])
    expect(of()).toEqual([['独占申请还没提交，等 Architect 处理', 'never', false]])
    expect(of(req({ status: 'rejected' }))).toEqual([['独占申请 XR-1 已被拒绝，等 Architect 处理', 'never', false]])
    expect(of(req({ status: 'running' }), { phase: 'exclusive', request: 'XR-1' })).toEqual([])
  })

  it('挂起在等的独占申请：只看还有效的；旧任务从原因里找申请号', () => {
    const requests = [req({ status: 'cancelled' }), req({ id: 'XR-2' })]
    expect(rows(wait(task('TK-1', 'blocked', { blockedOn: { resources: ['XR-1', 'XR-2'] } }), { resources: snap({ requests }) }))).toEqual([['等你批准独占（XR-2）', 'never', true]])
    expect(rows(wait(task('TK-1', 'blocked', { blockedOn: { reason: '等用户批准本机独占申请 XR-2' } }), { resources: snap({ requests }) }))).toEqual([['等你批准独占（XR-2）', 'never', true]])
  })

  it('本机正被独占：其他任务等它结束，写明谁在用和预计恢复时间', () => {
    const resources = snap({ state: { phase: 'exclusive', request: 'XR-9', windowEnd: iso(18) }, requests: [req({ id: 'XR-9', project: 'other', task: 'TK-7', status: 'running' })] })
    const expected = [['等本机独占结束（other TK-7 正在用，预计今天 18:00 结束）', 'never', false]]
    expect(rows(wait(task('TK-1'), { resources }))).toEqual(expected)
    expect(rows(wait(task('TK-1', 'blocked', { blockedOn: { reason: '资源让出：本机计算资源将被独占（other TK-7）' } }), { resources }))).toEqual(expected)
  })

  it('互斥资源：有人在用、前面有人排队都不能跳过；空闲的待派单任务不算等待', () => {
    const t = task('TK-1', 'todo', { resources: MX })
    expect(rows(wait(t, { resources: snap({ mutexes: [mutex({ holder: holder('TK-8'), queue: [queued('TK-7', 1), queued('TK-1', 2)] })] }) }))).toEqual([['等本地栈：TK-8 正在使用，前面还有 1 个', 'never', false]])
    expect(rows(wait(t, { resources: snap({ mutexes: [mutex({ holder: holder('TK-8', 'other') })] }) }))).toEqual([['等本地栈：other TK-8 正在使用', 'never', false]])
    expect(wait(t, { resources: snap({ mutexes: [mutex({ queue: [queued('TK-1', 1)] })] }) })).toBeUndefined()
    expect(rows(wait(t))).toEqual([['声明的互斥资源 MX-1 不存在，等 Architect 处理', 'never', false]])
  })

  it('挂起在等的互斥资源已空闲：会自动开始，不需要跳过', () => {
    const w = wait(task('TK-1', 'blocked', { blockedOn: { resources: ['MX-1'] } }), { resources: snap({ mutexes: [mutex({ queue: [queued('TK-1', 1)] })] }) })
    expect(rows(w)).toEqual([['等本地栈：已空闲，等合适的空闲 worker', 'auto', false]])
    expect(w?.startNow).toBe('none')
  })

  it('条件资源：没恢复、正在检查、脚本等你批准都不能跳过；可用的不再等', () => {
    const t = task('TK-1', 'todo', { resources: CD })
    const of = (c: Partial<ConditionView>): unknown[] => rows(wait(t, { resources: snap({ conditions: [cond(c)] }) }))
    expect(of({ detail: 'timeout' })).toEqual([['等VPN恢复（检查脚本输出：timeout）', 'never', false]])
    expect(of({ status: 'unknown' })).toEqual([['正在检查「VPN」', 'never', false]])
    expect(of({ script: undefined })).toEqual([['等你批准「VPN」的检查脚本', 'never', true]])
    expect(of({ status: 'available' })).toEqual([])
  })

  it('额度用完：不能跳过，显示重置时间', () => {
    const w = wait(task('TK-1'), { dispatch: { text: '限额中，18:30 重置', kind: 'quota' } })
    expect(rows(w)).toEqual([['额度用完，18:30 重置', 'never', false]])
  })

  it('条件都满足、还没恢复的挂起任务：写明马上恢复', () => {
    expect(rows(wait(task('TK-1', 'blocked', { dependsOn: ['TK-2'] }), { tasks: [task('TK-2', 'merged')] }))).toEqual([['条件已满足，马上恢复', 'auto', false]])
  })
})

describe('同时等几件事', () => {
  const phases = [phase('P-2', 'planned')]
  const t = task('TK-1', 'blocked', { dependsOn: ['TK-2'], notBefore: iso(18), phase: 'P-2', resources: EXCLUSIVE, blockedOn: { discussions: ['D-1'], reason: '等外部结论' } })
  const ctx = { tasks: [task('TK-2')], discussions: [disc('D-1', 'discussing')], phases, resources: snap({ requests: [req()] }) }

  it('要你处理的排最前，其次不能跳过的、要确认的、可以直接跳过的；列表显示最关键的一件和总数', () => {
    const w = wait(t, ctx)
    expect(w?.items.map((i) => i.kind)).toEqual(['exclusive', 'dependency', 'discussion', 'reason', 'time', 'phase'])
    expect(w?.text).toBe('等你批准独占（XR-1）（共 6 件）')
    expect(w?.needsUser).toBe(true)
  })

  it('有一件不能跳过就不能开始，并列出是哪几件', () => {
    const w = wait(t, ctx)
    expect(w?.startNow).toBe('blocked')
    expect(w?.blockers.map((i) => i.kind)).toEqual(['exclusive', 'dependency'])
  })

  it('有要确认的就先确认；会自动满足的不影响', () => {
    const mixed = task('TK-1', 'blocked', { notBefore: iso(18), blockedOn: { reason: '等外部结论', resources: ['MX-1'] } })
    expect(wait(mixed, { resources: snap({ mutexes: [mutex({ queue: [queued('TK-1', 1)] })] }) })?.startNow).toBe('confirm')
  })

  it('条件变化后立即按新状态算：独占批准并取得、暂停解除', () => {
    const x = task('TK-1', 'todo', { resources: EXCLUSIVE, notBefore: iso(18) })
    expect(wait(x, { resources: snap({ requests: [req()] }) })?.text).toBe('等你批准独占（XR-1）（共 2 件）')
    const granted = snap({ requests: [req({ status: 'running' })], state: { phase: 'exclusive', request: 'XR-1' } })
    expect(wait(x, { resources: granted })?.text).toBe('到今天 18:00')
    const { notBefore, ...released } = x
    void notBefore
    expect(wait(released, { resources: granted })).toBeUndefined()
  })
})

describe('派单规则用同一份判断', () => {
  it('notReadyReason 列出依赖、时间、时段、阶段；满足时没有原因', () => {
    const t = task('TK-1', 'todo', { dependsOn: ['TK-2'], notBefore: iso(18), phase: 'P-2' })
    expect(notReadyReason(t, [t, task('TK-2')], NOW, [phase('P-2', 'planned')])).toBe('等 TK-2 合并；到今天 18:00；等阶段 P-2 开始')
    expect(notReadyReason(task('TK-1'), [], NOW)).toBeUndefined()
  })
})
