import { taskWaitOf } from '../../src/shared/taskWait'
import { describe, expect, it } from 'vitest'
import { DEFAULT_LOCAL_COMPUTE, defaultResources, LOCAL_COMPUTE, type Availability, type ExclusiveRequest, type ResourceLockState, type ResourcePendingCard, type ResourceSnapshot } from '../../src/shared/resources'
import { confirmLead, buildResourcePatch, confirmCardView, formOfDef, moveInQueue, queueHint, statusBarView, taskResourceView, windowText } from '../../src/renderer/resourceLogic'

/** 本地时间 2030-06-15 hh:mm（不依赖真实时钟）。 */
const at = (h: number, m = 0, day = 15): number => new Date(2030, 5, day, h, m, 0, 0).getTime()
const iso = (ms: number): string => new Date(ms).toISOString()

const req = (over: Partial<ExclusiveRequest> = {}): ExclusiveRequest => ({
  id: 'XR-1',
  resource: LOCAL_COMPUTE,
  project: 'demo',
  task: 'TK-3',
  order: 0,
  batch: 'XR-1',
  reason: '性能测量',
  status: 'approved',
  requestedAt: iso(at(10)),
  decidedAt: iso(at(10, 5)),
  ...over
})

const snap = (state: Partial<ResourceLockState>, requests: ExclusiveRequest[] = [req()], holders = 0): ResourceSnapshot => ({
  resources: defaultResources(),
  states: [{ resource: LOCAL_COMPUTE, phase: 'shared', ...state }],
  requests,
  history: [],
  holders: { [LOCAL_COMPUTE]: holders }
})

describe('statusBarView：顶部状态条（TK-493）', () => {
  it('共享：不显示', () => {
    expect(statusBarView(snap({ phase: 'shared' }), at(21))).toBeNull()
    expect(statusBarView(null, at(21))).toBeNull()
  })

  it('让出中：显示申请方、等待任务数与剩余宽限', () => {
    const s = snap({ phase: 'yielding', request: 'XR-1', yieldStartedAt: iso(at(20)), windowEnd: iso(at(8, 0, 16)) }, [req({ status: 'approved' })], 2)
    const v = statusBarView(s, at(20, 6))
    expect(v?.kind).toBe('yielding')
    expect(v?.text).toBe('本机计算资源：让出中（demo TK-3） · 等待 2 个任务停下 · 剩 9 分钟')
  })

  it('独占中：显示持有者与结束时间', () => {
    const s = snap({ phase: 'exclusive', request: 'XR-1', windowEnd: iso(at(8, 0, 16)), warned: false }, [req({ status: 'running' })])
    const v = statusBarView(s, at(22))
    expect(v?.kind).toBe('exclusive')
    expect(v?.text).toBe('本机计算资源：独占中（demo TK-3） · 至 08:00')
  })

  it('到期提醒：距结束不足提醒时长（默认 30 分钟）时改为即将到期', () => {
    const s = snap({ phase: 'exclusive', request: 'XR-1', windowEnd: iso(at(8, 0, 16)), warned: true }, [req({ status: 'running' })])
    const v = statusBarView(s, at(7, 40, 16))
    expect(v?.kind).toBe('expiring')
    expect(v?.text).toContain('独占中（demo TK-3） · 至 08:00')
    expect(v?.text).toContain('即将到期，20 分钟后结束')
    // 刚好 30 分钟也算；31 分钟还不是
    expect(statusBarView(s, at(7, 30, 16))?.kind).toBe('expiring')
    expect(statusBarView(s, at(7, 29, 16))?.kind).toBe('exclusive')
  })
})

describe('queueHint：队列非空但不在可独占期', () => {
  it('白天有已批准的申请：提示下一个可独占期开始时间，状态条不显示', () => {
    const s = snap({ phase: 'shared' })
    expect(statusBarView(s, at(14))).toBeNull()
    expect(queueHint(s, at(14))).toBe('队列中有 1 条申请，不在可独占期，将于 6/15 20:00 开始')
  })

  it('队列为空 / 正在让出或独占：没有提示', () => {
    expect(queueHint(snap({ phase: 'shared' }, []), at(14))).toBeNull()
    expect(queueHint(snap({ phase: 'exclusive', request: 'XR-1', windowEnd: iso(at(8, 0, 16)) }, [req({ status: 'running' })]), at(22))).toBeNull()
    expect(queueHint(null, at(14))).toBeNull()
  })

  it('已在可独占期且队首可开始：即将让出', () => {
    expect(queueHint(snap({ phase: 'shared' }), at(21))).toBe('队列中有 1 条申请，即将开始让出')
  })

  it('「允许但从明晚开始」：今晚在窗口内也要等到明晚', () => {
    const tomorrow = iso(at(20, 0, 16))
    expect(queueHint(snap({ phase: 'shared' }, [req({ notBefore: tomorrow })]), at(21))).toBe('队列中有 1 条申请，不在可独占期，将于 6/16 20:00 开始')
  })
})

describe('taskResourceView：任务详情', () => {
  const base = { id: 'TK-3' }

  it('没有独占声明、没有申请：不显示', () => {
    expect(taskResourceView({ ...base }, 'demo', snap({ phase: 'shared' }, []))).toBeNull()
    expect(taskResourceView({ ...base, resources: [{ resource: LOCAL_COMPUTE, mode: 'shared' }] }, 'demo', null)).toBeNull()
  })

  it('独占声明与申请状态', () => {
    const v = taskResourceView({ ...base, resources: [{ resource: LOCAL_COMPUTE, mode: 'exclusive' }] }, 'demo', snap({ phase: 'shared' }, [req({ status: 'pending' })]))
    expect(v?.claim).toBe('本机计算资源：独占')
    expect(v?.request).toBe('XR-1 · 待批准')
  })

  it('被中断的申请写明回到队列；在等什么由等待状态说明', () => {
    expect(taskResourceView({ ...base, resources: [{ resource: LOCAL_COMPUTE, mode: 'exclusive' }] }, 'demo', snap({ phase: 'shared' }, [req({ status: 'suspended' })]))?.request).toBe('XR-1 · 已中断，回到队列')
  })
})

describe('confirmCardView：独占申请确认卡', () => {
  it('任务按顺序、理由、受影响项目与执行中任务数', () => {
    const card: ResourcePendingCard = {
      requests: [req({ id: 'XR-2', task: 'TK-8', order: 1, batch: 'XR-1', status: 'pending' }), req({ id: 'XR-1', task: 'TK-7', order: 0, status: 'pending' })],
      impact: [
        { project: 'demo', running: 2 },
        { project: 'beta', running: 0 },
        { project: 'gamma', running: 1 }
      ]
    }
    const v = confirmCardView(card)
    expect(v?.tasks).toEqual(['TK-7', 'TK-8'])
    expect(v?.reason).toBe('性能测量')
    expect(v?.affected).toEqual([
      { project: 'demo', running: 2 },
      { project: 'gamma', running: 1 }
    ])
    expect(v?.runningTotal).toBe(3)
    expect(confirmCardView({ requests: [], impact: [] })).toBeNull()
  })
})

describe('设置页表单', () => {
  const def = defaultResources()[0]

  it('没有修改：补丁为空；只带变化的字段', () => {
    expect(buildResourcePatch(def, formOfDef(def))).toEqual({ patch: {} })
    const form = { ...formOfDef(def), preemptGraceMin: '20' }
    expect(buildResourcePatch(def, form)).toEqual({ patch: { preemptGraceMin: 20 } })
  })

  it('可独占期支持跨零点，展示带「次日」', () => {
    const form = { ...formOfDef(def), windows: [{ start: '22:00', end: '06:00' }] }
    expect(buildResourcePatch(def, form)).toEqual({ patch: { exclusiveWindows: [{ start: '22:00', end: '06:00' }] } })
    expect(windowText({ start: '20:00', end: '08:00' })).toBe('20:00–次日 08:00')
    expect(windowText({ start: '01:00', end: '05:00' })).toBe('01:00–05:00')
  })

  it('校验：空窗口、相同起止、非法分钟数', () => {
    expect(buildResourcePatch(def, { ...formOfDef(def), windows: [] })).toEqual({ error: '至少需要一个可独占期' })
    expect(buildResourcePatch(def, { ...formOfDef(def), windows: [{ start: '08:00', end: '08:00' }] })).toEqual({ error: '可独占期的开始与结束不能相同' })
    expect(buildResourcePatch(def, { ...formOfDef(def), windows: [{ start: '', end: '08:00' }] })).toEqual({ error: '可独占期的时间格式应为 HH:MM' })
    expect(buildResourcePatch(def, { ...formOfDef(def), preemptGraceMin: 'abc' })).toEqual({ error: '让出宽限应为 0–240 分钟的整数' })
    expect(buildResourcePatch(def, { ...formOfDef(def), expiryWarnMin: '241' })).toEqual({ error: '到期提醒应为 0–240 分钟的整数' })
  })

  it('队列调整：上移 / 下移一位，越界不动', () => {
    expect(moveInQueue(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c'])
    expect(moveInQueue(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b'])
    expect(moveInQueue(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c'])
    expect(moveInQueue(['a', 'b', 'c'], 'c', 1)).toEqual(['a', 'b', 'c'])
    expect(moveInQueue(['a', 'b'], 'x', 1)).toEqual(['a', 'b'])
  })
})

describe('独占时段模式下的文字（TK-583）', () => {
  const at = new Date(2026, 11, 10, 12, 0).getTime()
  const req: ExclusiveRequest = { id: 'XR-1', resource: LOCAL_COMPUTE, project: 'demo', task: 'TK-3', order: 0, batch: 'XR-1', reason: 'r', status: 'approved', requestedAt: new Date(at).toISOString() }
  const snap = (availability: Availability, over: Partial<ExclusiveRequest> = {}): ResourceSnapshot => ({ resources: [{ ...DEFAULT_LOCAL_COMPUTE, availability }], states: [], requests: [{ ...req, ...over }], history: [] })
  const tomorrow = new Date(2026, 11, 11, 20, 0).toISOString()

  it('队列提示与等待原因', () => {
    expect(queueHint(snap('never'), at)).toBe('队列中有 1 条申请，已禁止独占，等解除')
    expect(queueHint(snap('always'), at)).toBe('队列中有 1 条申请，即将开始让出')
    expect(queueHint(snap('always', { notBefore: tomorrow }), at)).toBe('队列中有 1 条申请，将于 12/11 20:00 开始')
    expect(queueHint(snap('window'), at)).toBe('队列中有 1 条申请，不在可独占期，将于 12/10 20:00 开始')
    const wait = (s: ResourceSnapshot): string | undefined => taskWaitOf({ id: 'TK-3', title: 't', status: 'blocked', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', blockedOn: { resources: ['XR-1'] } }, { now: at, project: 'demo', tasks: [], discussions: [], phases: [], resources: s })?.text
    expect(wait(snap('never'))).toBe('等本机独占（XR-1 已批准，已禁止独占，等解除）')
    expect(wait(snap('always'))).toBe('等本机独占（XR-1 已批准，即将开始）')
    expect(wait(snap('always', { notBefore: tomorrow }))).toBe('等本机独占（XR-1 已批准，等 12/11 20:00 起）')
  })

  it('确认卡说明按模式写', () => {
    expect(confirmLead('window', '20:00–次日 08:00')).toContain('可独占期为 20:00–次日 08:00')
    expect(confirmLead('always', 'x')).toContain('批准后立即')
    expect(confirmLead('never', 'x')).toContain('已禁止独占')
  })
})
