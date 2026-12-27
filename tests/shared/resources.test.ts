import { describe, expect, it } from 'vitest'
import {
  canAcquire,
  compatible,
  currentWindow,
  DEFAULT_LOCAL_COMPUTE,
  effectiveClaims,
  exclusiveClaim,
  isYieldReason,
  onlyWaitsForRequest,
  pickHead,
  LOCAL_COMPUTE,
  lockStatusText,
  nextWake,
  nextWindow,
  queueHead,
  queueOf,
  sharedState,
  startFromNextNight,
  stepLock,
  validateResourceDef,
  type RequestTaskStates,
  yieldReason,
  type ExclusiveRequest,
  type ResourceLockState
} from '../../src/shared/resources'

/** 本地时间 2026-12-10 的某个时刻（dayOffset 天后） */
const t = (h: number, m = 0, dayOffset = 0): number => new Date(2026, 11, 10 + dayOffset, h, m, 0, 0).getTime()
const iso = (ms: number): string => new Date(ms).toISOString()
const def = DEFAULT_LOCAL_COMPUTE

const req = (id: string, patch: Partial<ExclusiveRequest> = {}): ExclusiveRequest => ({
  id,
  resource: LOCAL_COMPUTE,
  project: 'demo',
  task: `TK-${id.slice(3)}`,
  order: 0,
  batch: 'b1',
  reason: '性能测量',
  status: 'approved',
  requestedAt: iso(t(10)),
  decidedAt: iso(t(11)),
  ...patch
})

describe('可独占期（本地时间，可跨零点）', () => {
  const w = def.exclusiveWindows
  it('20:00–08:00：晚上与凌晨都在窗口内，白天不在', () => {
    expect(currentWindow(w, t(21))).toEqual({ start: t(20), end: t(8, 0, 1) })
    expect(currentWindow(w, t(3))).toEqual({ start: t(20, 0, -1), end: t(8) })
    expect(currentWindow(w, t(20))).toEqual({ start: t(20), end: t(8, 0, 1) })
    expect(currentWindow(w, t(8))).toBeNull()
    expect(currentWindow(w, t(12))).toBeNull()
  })
  it('不跨零点的窗口', () => {
    const day = [{ start: '12:00', end: '13:30' }]
    expect(currentWindow(day, t(12, 45))).toEqual({ start: t(12), end: t(13, 30) })
    expect(currentWindow(day, t(13, 30))).toBeNull()
  })
  it('下一个窗口与「从明晚开始」', () => {
    expect(nextWindow(w, t(12))).toEqual({ start: t(20), end: t(8, 0, 1) })
    expect(nextWindow(w, t(21))).toEqual({ start: t(20, 0, 1), end: t(8, 0, 2) })
    // 白天批准「从明晚开始」：跳过今晚
    expect(startFromNextNight(w, t(12))).toBe(t(20, 0, 1))
    // 当晚（窗口内）批准「从明晚开始」：跳过正在进行的这一晚
    expect(startFromNextNight(w, t(23))).toBe(t(20, 0, 1))
    expect(startFromNextNight(w, t(2, 0, 1))).toBe(t(20, 0, 1))
  })
})

describe('声明与兼容', () => {
  it('不写声明 = 本机计算资源的共享访问；S/S 兼容，S/X、X/X 互斥', () => {
    expect(effectiveClaims(undefined)).toEqual([{ resource: LOCAL_COMPUTE, mode: 'shared' }])
    expect(effectiveClaims([])).toEqual([{ resource: LOCAL_COMPUTE, mode: 'shared' }])
    expect(exclusiveClaim([{ resource: LOCAL_COMPUTE, mode: 'exclusive' }])).toBe(true)
    // 只声明互斥资源（TK-544）：仍默认需要本机计算资源的共享锁
    expect(effectiveClaims([{ resource: 'MX-1', mode: 'exclusive' }])).toEqual([{ resource: LOCAL_COMPUTE, mode: 'shared' }, { resource: 'MX-1', mode: 'exclusive' }])
    expect(exclusiveClaim([{ resource: 'MX-1', mode: 'exclusive' }])).toBe(false)
    expect(exclusiveClaim(undefined)).toBe(false)
    expect(compatible('shared', 'shared')).toBe(true)
    expect(compatible('shared', 'exclusive')).toBe(false)
    expect(compatible('exclusive', 'exclusive')).toBe(false)
  })

  it('S 锁只在共享状态授权；X 锁只给持锁申请的任务', () => {
    const rs = [req('XR-1', { status: 'running' })]
    expect(canAcquire(undefined, 'shared')).toBe(true)
    expect(canAcquire({ resource: LOCAL_COMPUTE, phase: 'yielding', request: 'XR-1' }, 'shared')).toBe(false)
    const ex: ResourceLockState = { resource: LOCAL_COMPUTE, phase: 'exclusive', request: 'XR-1' }
    expect(canAcquire(ex, 'shared')).toBe(false)
    expect(canAcquire(ex, 'exclusive', { project: 'demo', task: 'TK-1' }, rs)).toBe(true)
    expect(canAcquire(ex, 'exclusive', { project: 'demo', task: 'TK-2' }, rs)).toBe(false)
    expect(canAcquire(ex, 'exclusive', { project: 'other', task: 'TK-1' }, rs)).toBe(false)
    expect(canAcquire(sharedState(LOCAL_COMPUTE), 'exclusive', { project: 'demo', task: 'TK-1' }, rs)).toBe(false)
  })
})

describe('队列', () => {
  it('按批准时间排，同一批内按 order；未到 notBefore 的不算队首；只含已批准 / 挂起回队列的', () => {
    const rs = [
      req('XR-1', { decidedAt: iso(t(12)), batch: 'b2', order: 1 }),
      req('XR-2', { decidedAt: iso(t(12)), batch: 'b2', order: 0 }),
      req('XR-3', { decidedAt: iso(t(11)), notBefore: iso(t(20, 0, 1)) }),
      req('XR-4', { status: 'pending', decidedAt: undefined }),
      req('XR-5', { status: 'rejected' }),
      req('XR-6', { status: 'suspended', decidedAt: iso(t(13)) })
    ]
    expect(queueOf(rs, LOCAL_COMPUTE).map((r) => r.id)).toEqual(['XR-3', 'XR-2', 'XR-1', 'XR-6'])
    expect(queueHead(rs, LOCAL_COMPUTE, t(21))?.id).toBe('XR-2')
    expect(queueHead(rs, LOCAL_COMPUTE, t(21, 0, 1))?.id).toBe('XR-3')
  })
})

describe('锁状态机', () => {
  const run = (state: ResourceLockState, requests: ExclusiveRequest[], now: number, sharedHolders = 0) => stepLock({ def, state, requests, now, sharedHolders })

  it('白天或队列为空：保持共享，不产生副作用', () => {
    expect(run(sharedState(LOCAL_COMPUTE), [req('XR-1')], t(12)).effects).toEqual([])
    expect(run(sharedState(LOCAL_COMPUTE), [], t(21)).effects).toEqual([])
  })

  it('共享 → 让出中 → （持有者都停下）独占中 → 持锁任务结束交给下一个 → 队列空回到共享', () => {
    let rs = [req('XR-1', { order: 0 }), req('XR-2', { order: 1 })]
    let s = sharedState(LOCAL_COMPUTE)
    let o = run(s, rs, t(20), 2)
    expect(o.state).toMatchObject({ phase: 'yielding', request: 'XR-1', windowEnd: iso(t(8, 0, 1)) })
    expect(o.effects).toEqual([expect.objectContaining({ kind: 'yieldStart', graceEnd: t(20, 15) })])
    s = o.state
    // 还有持有者、未到宽限：不变
    o = run(s, rs, t(20, 5), 1)
    expect(o.effects).toEqual([])
    expect(o.state.phase).toBe('yielding')
    // 全部停下：授权
    o = run(s, rs, t(20, 6), 0)
    expect(o.state).toMatchObject({ phase: 'exclusive', request: 'XR-1', warned: false })
    expect(o.effects.map((e) => e.kind)).toEqual(['grant'])
    expect(o.requests[0]).toMatchObject({ status: 'running', startedAt: iso(t(20, 6)) })
    s = o.state
    rs = o.requests
    // 幂等：再推进一次没有新副作用
    expect(run(s, rs, t(21)).effects).toEqual([])
    // XR-1 完成：交给 XR-2
    rs = rs.map((r) => (r.id === 'XR-1' ? { ...r, status: 'done' } : r))
    o = run(s, rs, t(22))
    expect(o.state).toMatchObject({ phase: 'exclusive', request: 'XR-2' })
    expect(o.effects.map((e) => e.kind)).toEqual(['grant'])
    s = o.state
    rs = o.requests.map((r) => (r.id === 'XR-2' ? { ...r, status: 'done' } : r))
    o = run(s, rs, t(23))
    expect(o.state).toMatchObject({ resource: LOCAL_COMPUTE, phase: 'shared' })
    expect(o.state.request).toBeUndefined()
    expect(o.effects.map((e) => e.kind)).toEqual(['release'])
  })

  it('宽限到期仍有持有者：中断当前一轮再授权', () => {
    const rs = [req('XR-1')]
    const s = run(sharedState(LOCAL_COMPUTE), rs, t(20), 3).state
    const o = run(s, rs, t(20, 15), 2)
    expect(o.effects.map((e) => e.kind)).toEqual(['interruptShared', 'grant'])
    expect(o.state.phase).toBe('exclusive')
  })

  it('到期前 30 分钟提醒一次；到期时未完成的挂起回队列并释放', () => {
    let rs = [req('XR-1')]
    let s = run(sharedState(LOCAL_COMPUTE), rs, t(20), 0).state
    const g = run(s, rs, t(20), 0)
    s = g.state
    rs = g.requests
    expect(run(s, rs, t(7, 29, 1)).effects).toEqual([])
    const w = run(s, rs, t(7, 30, 1))
    expect(w.effects).toEqual([expect.objectContaining({ kind: 'expiryWarn', windowEnd: t(8, 0, 1) })])
    s = w.state
    expect(run(s, rs, t(7, 45, 1)).effects).toEqual([])
    const e = run(s, rs, t(8, 0, 1))
    expect(e.effects.map((x) => x.kind)).toEqual(['windowEnd', 'release'])
    expect(e.requests[0]).toMatchObject({ status: 'suspended', note: '可独占期结束' })
    expect(e.state.phase).toBe('shared')
    // 白天：挂起的申请留在队列，不再授权
    expect(run(e.state, e.requests, t(12, 0, 1)).effects).toEqual([])
    // 下一个可独占期：重新让出、授权
    const next = run(e.state, e.requests, t(20, 0, 1))
    expect(next.effects.map((x) => x.kind)).toEqual(['yieldStart'])
  })

  it('让出中申请被撤回或出了可独占期：回到共享', () => {
    const rs = [req('XR-1')]
    const s = run(sharedState(LOCAL_COMPUTE), rs, t(20), 1).state
    const cancelled = run(s, [{ ...rs[0], status: 'cancelled' }], t(20, 5), 1)
    expect(cancelled.effects.map((e) => e.kind)).toEqual(['release'])
    expect(cancelled.state.phase).toBe('shared')
  })

  it('可独占期结束时仍未批准的申请：通知一次（顺延）', () => {
    const rs = [req('XR-1', { status: 'pending', decidedAt: undefined, requestedAt: iso(t(19)) })]
    const o = run(sharedState(LOCAL_COMPUTE), rs, t(8, 1, 1))
    expect(o.effects).toEqual([expect.objectContaining({ kind: 'pendingMissed', requests: [expect.objectContaining({ id: 'XR-1' })] })])
    expect(run(o.state, rs, t(9, 0, 1)).effects).toEqual([])
    // 白天提交的申请在下一晚结束前不算错过
    const fresh = [req('XR-2', { status: 'pending', decidedAt: undefined, requestedAt: iso(t(12, 0, 1)) })]
    expect(run(o.state, fresh, t(13, 0, 1)).effects).toEqual([])
  })

  it('下一次推进时刻：可独占期开始 / 宽限到期 / 到期提醒 / 结束', () => {
    const rs = [req('XR-1')]
    expect(nextWake(def, sharedState(LOCAL_COMPUTE), rs, t(12))).toBe(t(20))
    const y = run(sharedState(LOCAL_COMPUTE), rs, t(20), 1).state
    expect(nextWake(def, y, rs, t(20))).toBe(t(20, 15))
    const g = run(y, rs, t(20, 1), 0)
    expect(nextWake(def, g.state, g.requests, t(21))).toBe(t(7, 30, 1))
  })
})

describe('授锁前检查任务可执行（TK-509）', () => {
  const step = (rs: ExclusiveRequest[], states: RequestTaskStates, now: number, state: ResourceLockState = sharedState(LOCAL_COMPUTE)) => stepLock({ def, state, requests: rs, now, sharedHolders: 0, taskStates: states })

  it('队首任务因别的原因挂起：不让出机器、通知一次；顺位靠后且能执行的申请照常让出', () => {
    const rs = [req('XR-1', { decidedAt: iso(t(11)) }), req('XR-2', { decidedAt: iso(t(12)) })]
    const states: RequestTaskStates = { 'XR-1': { state: 'blocked', detail: '等 D-5' } }
    const o = step(rs, states, t(20))
    expect(o.effects.map((e) => e.kind)).toEqual(['taskSkipped', 'yieldStart'])
    expect(o.state).toMatchObject({ phase: 'yielding', request: 'XR-2' })
    expect(o.effects[0]).toMatchObject({ kind: 'taskSkipped', detail: '等 D-5', windowEnd: t(8, 0, 1) })
  })

  it('只有一条且任务挂起：保持共享，同一可独占期内再推进不重复通知，下一晚再通知', () => {
    const rs = [req('XR-1')]
    const states: RequestTaskStates = { 'XR-1': { state: 'blocked', detail: '等 D-5' } }
    let o = step(rs, states, t(20))
    expect(o.state.phase).toBe('shared')
    expect(o.effects.map((e) => e.kind)).toEqual(['taskSkipped'])
    const s = o.state
    o = step(rs, states, t(23), s)
    expect(o.effects).toEqual([])
    o = step(rs, states, t(20, 0, 1), s)
    expect(o.effects.map((e) => e.kind)).toEqual(['taskSkipped'])
    // 解除挂起后，同一晚就能让出
    o = step(rs, {}, t(23), s)
    expect(o.state).toMatchObject({ phase: 'yielding', request: 'XR-1' })
  })

  it('可独占期之外不通知（只在可独占期内通知一次）', () => {
    const o = step([req('XR-1')], { 'XR-1': { state: 'blocked', detail: 'x' } }, t(12))
    expect(o.effects).toEqual([])
  })

  it('任务已结束：申请收尾（cancelled 任务 → cancelled，其余 → done），不让出', () => {
    const rs = [req('XR-1'), req('XR-2', { task: 'TK-2' })]
    const o = step(rs, { 'XR-1': { state: 'ended', taskStatus: 'done' }, 'XR-2': { state: 'ended', taskStatus: 'cancelled' } }, t(20))
    expect(o.state.phase).toBe('shared')
    expect(o.effects.map((e) => e.kind)).toEqual(['requestEnded', 'requestEnded'])
    expect(o.requests.map((r) => r.status)).toEqual(['done', 'cancelled'])
  })

  it('持锁任务结束后交给下一个时同样跳过不可执行的申请', () => {
    const rs = [req('XR-1', { status: 'running' }), req('XR-2', { decidedAt: iso(t(12)) }), req('XR-3', { decidedAt: iso(t(13)) })]
    const state: ResourceLockState = { resource: LOCAL_COMPUTE, phase: 'exclusive', request: 'XR-1', windowEnd: iso(t(8, 0, 1)) }
    const finished = rs.map((r) => (r.id === 'XR-1' ? { ...r, status: 'done' as const } : r))
    const o = step(finished, { 'XR-2': { state: 'blocked', detail: 'x' } }, t(22), state)
    expect(o.state).toMatchObject({ phase: 'exclusive', request: 'XR-3' })
  })

  it('pickHead 与 onlyWaitsForRequest', () => {
    expect(pickHead([req('XR-1')], LOCAL_COMPUTE, t(21)).head?.id).toBe('XR-1')
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['XR-1'] } }, 'XR-1', true)).toBe(true)
    expect(onlyWaitsForRequest({ blockedOn: { reason: '等用户批准本机独占申请 XR-1' } }, 'XR-1', true)).toBe(true)
    expect(onlyWaitsForRequest({ blockedOn: { reason: '等用户批准本机独占申请 XR-12' } }, 'XR-1', true)).toBe(false) // 不是同一个编号
    expect(onlyWaitsForRequest({ blockedOn: { reason: '等 XR-1', discussions: ['D-5'] } }, 'XR-1', true)).toBe(false)
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['XR-1'] } }, 'XR-1', false)).toBe(false) // 依赖未满足
    expect(onlyWaitsForRequest({ blockedOn: { reason: '等环境' } }, 'XR-1', true)).toBe(false)
    expect(onlyWaitsForRequest({}, 'XR-1', true)).toBe(false)
  })

  it('同时等互斥资源、别的独占申请或条件资源：只有全部满足才解除（TK-591）', () => {
    // 授予 XR-1 的独占锁时，MX-1 还没拿到，任务不能因此解除挂起（与互斥资源一侧的守卫对称）
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['MX-1', 'XR-1'] } }, 'XR-1', true)).toBe(false)
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['XR-2', 'XR-1'] } }, 'XR-1', true)).toBe(false)
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['MX-1'] } }, 'XR-1', true)).toBe(false)
    // 还有别的资源时，即使自由文本原因里提到了 XR-1 也不解除
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['MX-1'], reason: '等独占 XR-1' } }, 'XR-1', true)).toBe(false)
    // 条件资源：条件满足才算数，与 XR-1 一起等时全部满足才解除
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['CD-1', 'XR-1'] } }, 'XR-1', true, false)).toBe(false)
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['CD-1', 'XR-1'] } }, 'XR-1', true, true)).toBe(true)
    // 只等 XR-1（或只等 XR-1 与满足的条件）时行为不变
    expect(onlyWaitsForRequest({ blockedOn: { resources: ['XR-1'] } }, 'XR-1', true, true)).toBe(true)
  })
})

describe('校验与文字', () => {
  it('资源定义校验', () => {
    expect(() => validateResourceDef(def)).not.toThrow()
    expect(() => validateResourceDef({ ...def, exclusiveWindows: [{ start: '25:00', end: '08:00' }] })).toThrow(/HH:MM/)
    expect(() => validateResourceDef({ ...def, exclusiveWindows: [] })).toThrow(/至少/)
    expect(() => validateResourceDef({ ...def, preemptGraceMin: -1 })).toThrow(/宽限/)
  })
  it('让出原因与状态条', () => {
    const r = req('XR-1', { task: 'TK-9' })
    expect(isYieldReason(yieldReason(def, r))).toBe(true)
    expect(isYieldReason('等 D-3')).toBe(false)
    expect(lockStatusText(def, { resource: LOCAL_COMPUTE, phase: 'exclusive', request: 'XR-1', windowEnd: iso(t(8, 0, 1)) }, [r], t(21))).toBe('本机计算资源：独占中（demo TK-9） · 至 08:00')
    expect(lockStatusText(def, { resource: LOCAL_COMPUTE, phase: 'yielding', request: 'XR-1', yieldStartedAt: iso(t(20)) }, [r], t(20, 6), 2)).toBe('本机计算资源：让出中（demo TK-9） · 等待 2 个任务停下 · 剩 9 分钟')
    expect(lockStatusText(def, sharedState(LOCAL_COMPUTE), [r], t(12))).toBeNull()
  })
})
