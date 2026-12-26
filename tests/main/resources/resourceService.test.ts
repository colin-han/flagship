import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LOCKS_FILE, RESOURCES_FILE, ResourceService, type ResourceServiceDeps } from '../../../src/main/resources/resourceService'
import { whenLocksIdle } from '../../../src/main/store/atomicFile'
import { LOCAL_COMPUTE, type LockEffect } from '../../../src/shared/resources'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { waitFor } from '../../helpers/waitFor'

/** 本地时间 2026-12-10 的某个时刻（dayOffset 天后） */
const t = (h: number, m = 0, dayOffset = 0): number => new Date(2026, 11, 10 + dayOffset, h, m, 0, 0).getTime()

let dir: string
let clock: ManualClock
let holders: number
let effects: LockEffect[]
let pendings: string[][]
let services: ResourceService[]

function make(over: Partial<ResourceServiceDeps> = {}): ResourceService {
  const s = new ResourceService({
    dataDir: dir,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    sharedHolders: async () => holders,
    apply: async (e) => void effects.push(e),
    onChange: () => undefined,
    onPending: (rs) => void pendings.push(rs.map((r) => r.id)),
    log: () => undefined,
    ...over
  })
  services.push(s)
  return s
}

/** 推进时钟并等这次推进触发的状态机跑完 */
async function advanceTo(s: ResourceService, ms: number): Promise<void> {
  clock.advance(ms - clock.now())
  await s.tick()
}

const kinds = (): string[] => effects.map((e) => e.kind)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-resources-'))
  clock = manualClock(t(12))
  holders = 0
  effects = []
  pendings = []
  services = []
})

afterEach(async () => {
  for (const s of services) s.dispose()
  await whenLocksIdle()
  await rm(dir, { recursive: true, force: true })
})

describe('ResourceService', () => {
  it('首次启动写默认定义（20:00–08:00、宽限 15、提醒 30），资源处于共享', async () => {
    const s = make()
    await s.start()
    const defs = JSON.parse(await readFile(join(dir, RESOURCES_FILE), 'utf8')) as { exclusiveWindows: unknown; preemptGraceMin: number; expiryWarnMin: number }[]
    expect(defs[0]).toMatchObject({ exclusiveWindows: [{ start: '20:00', end: '08:00' }], preemptGraceMin: 15, expiryWarnMin: 30 })
    expect(s.isShared()).toBe(true)
    expect(s.gate('demo', { id: 'TK-1' })).toBeUndefined()
  })

  it('提交申请 → 弹确认；拒绝后 rejected；批准后进入队列（同一批按顺序）', async () => {
    const s = make()
    await s.start()
    const rs = await s.request('demo', ['TK-3', 'TK-4'], '性能测量')
    expect(rs.map((r) => [r.id, r.order, r.batch, r.status])).toEqual([
      ['XR-1', 0, 'XR-1', 'pending'],
      ['XR-2', 1, 'XR-1', 'pending']
    ])
    expect(pendings).toEqual([['XR-1', 'XR-2']])
    expect(s.gate('demo', { id: 'TK-3', resources: [{ resource: LOCAL_COMPUTE, mode: 'exclusive' }] })).toMatch(/待用户批准/)
    // 同一任务不重复提交
    expect(await s.request('demo', ['TK-3'], 'x')).toEqual([])
    const r2 = await s.request('demo', ['TK-5'], '基准')
    await s.decide(r2[0].batch, 'reject')
    expect(s.snapshot().requests.find((r) => r.id === 'XR-3')?.status).toBe('rejected')
    await s.decide('XR-1', 'approve')
    expect(s.snapshot().requests.filter((r) => r.status === 'approved').map((r) => r.id)).toEqual(['XR-1', 'XR-2'])
    expect(s.gate('demo', { id: 'TK-3', resources: [{ resource: LOCAL_COMPUTE, mode: 'exclusive' }] })).toMatch(/排队中（第 1 位）/)
    await expect(s.decide('XR-1', 'approve')).rejects.toThrow(/没有待确认/)
  })

  it('进入可独占期：让出中（新的共享不再授权）→ 宽限到期中断 → 独占 → 到期前提醒 → 到期挂起回队列 → 回到共享', async () => {
    const s = make()
    await s.start()
    await s.request('demo', ['TK-3'], '性能测量')
    await s.decide('XR-1', 'approve')
    holders = 2
    await advanceTo(s, t(20))
    expect(kinds()).toEqual(['yieldStart'])
    expect(s.stateOf().phase).toBe('yielding')
    expect(s.isShared()).toBe(false)
    expect(s.gate('other', { id: 'TK-9' })).toMatch(/资源让出中/)
    // 宽限内还有持有者：不变
    await advanceTo(s, t(20, 10))
    expect(kinds()).toEqual(['yieldStart'])
    // 宽限到期：定时器自动推进
    clock.advance(t(20, 15) - clock.now())
    await waitFor(() => expect(kinds()).toEqual(['yieldStart', 'interruptShared', 'grant']))
    expect(s.stateOf()).toMatchObject({ phase: 'exclusive', request: 'XR-1' })
    expect(s.gate('demo', { id: 'TK-3', resources: [{ resource: LOCAL_COMPUTE, mode: 'exclusive' }] })).toBeUndefined()
    expect(s.gate('other', { id: 'TK-9' })).toBe('资源被独占至 08:00')
    clock.advance(t(7, 30, 1) - clock.now())
    await waitFor(() => expect(kinds()).toContain('expiryWarn'))
    clock.advance(t(8, 0, 1) - clock.now())
    await waitFor(() => expect(kinds().slice(-2)).toEqual(['windowEnd', 'release']))
    expect(s.isShared()).toBe(true)
    expect(s.snapshot().requests[0]).toMatchObject({ status: 'suspended', note: '可独占期结束' })
    expect(s.snapshot().history.map((h) => h.text).join('\n')).toMatch(/可独占期结束/)
  })

  it('持有者都停下就立即授权；持锁任务结束交给下一个，队列空回到共享', async () => {
    const s = make()
    await s.start()
    await s.request('demo', ['TK-3', 'TK-4'], '性能测量')
    await s.decide('XR-1', 'approve')
    await advanceTo(s, t(21))
    expect(kinds()).toEqual(['yieldStart', 'grant'])
    await s.taskChanged('demo', { id: 'TK-3', status: 'merged' })
    expect(s.stateOf()).toMatchObject({ phase: 'exclusive', request: 'XR-2' })
    await s.taskChanged('demo', { id: 'TK-4', status: 'done' })
    expect(s.isShared()).toBe(true)
    expect(kinds()).toEqual(['yieldStart', 'grant', 'grant', 'release'])
    expect(s.snapshot().requests.map((r) => r.status)).toEqual(['done', 'done'])
  })

  it('资源声明改回共享：撤回申请；撤回让出中的申请回到共享', async () => {
    const s = make()
    await s.start()
    await s.request('demo', ['TK-3'], '性能测量')
    await s.decide('XR-1', 'approve')
    holders = 1
    await advanceTo(s, t(20))
    expect(s.stateOf().phase).toBe('yielding')
    await s.taskChanged('demo', { id: 'TK-3', status: 'todo', resources: [] })
    expect(s.snapshot().requests[0]).toMatchObject({ status: 'cancelled', note: '资源声明改回共享' })
    expect(s.isShared()).toBe(true)
    await expect(s.cancel('XR-1')).rejects.toThrow(/不能撤回/)
  })

  it('撤回只能撤本项目的；「允许，但从明晚开始」今晚不授权', async () => {
    const s = make()
    await s.start()
    await s.request('demo', ['TK-3'], '性能测量')
    await expect(s.cancel('XR-1', { project: 'other' })).rejects.toThrow(/不属于本项目/)
    await s.decide('XR-1', 'approveFromNextNight')
    expect(s.snapshot().requests[0].notBefore).toBe(new Date(t(20, 0, 1)).toISOString())
    await advanceTo(s, t(21))
    expect(kinds()).toEqual([])
    await advanceTo(s, t(20, 0, 1))
    expect(kinds()).toEqual(['yieldStart', 'grant'])
  })

  it('可独占期结束时仍未批准：顺延并通知一次', async () => {
    const s = make()
    await s.start()
    await advanceTo(s, t(21))
    await s.request('demo', ['TK-3'], '性能测量')
    clock.advance(t(8, 0, 1) - clock.now())
    await waitFor(() => expect(kinds()).toEqual(['pendingMissed']))
    await advanceTo(s, t(9, 0, 1))
    expect(kinds()).toEqual(['pendingMissed'])
  })

  it('app 重启后恢复任一状态；两个实例（本机两个项目视角）读到同一份锁状态', async () => {
    const a = make()
    await a.start()
    await a.request('demo', ['TK-3'], '性能测量')
    await a.decide('XR-1', 'approve')
    holders = 1
    await advanceTo(a, t(20))
    expect(a.stateOf().phase).toBe('yielding')
    a.dispose()
    // 重启：新实例从文件恢复让出中，宽限到期照常推进
    const b = make()
    await b.start()
    expect(b.stateOf()).toMatchObject({ phase: 'yielding', request: 'XR-1' })
    expect(b.gate('beta', { id: 'TK-7' })).toMatch(/让出中/)
    holders = 0
    await b.tick()
    expect(b.stateOf().phase).toBe('exclusive')
    b.dispose()
    const c = make()
    await c.start()
    expect(c.stateOf()).toMatchObject({ phase: 'exclusive', request: 'XR-1' })
    expect(c.gate('beta', { id: 'TK-7' })).toBe('资源被独占至 08:00')
    const file = JSON.parse(await readFile(join(dir, LOCKS_FILE), 'utf8')) as { states: { phase: string }[] }
    expect(file.states[0].phase).toBe('exclusive')
  })

  it('修改资源定义：校验后持久化；损坏的定义文件回退默认值', async () => {
    const s = make()
    await s.start()
    await s.updateDef(LOCAL_COMPUTE, { exclusiveWindows: [{ start: '22:00', end: '06:00' }], preemptGraceMin: 5 })
    await expect(s.updateDef(LOCAL_COMPUTE, { preemptGraceMin: -1 })).rejects.toThrow(/宽限/)
    s.dispose()
    const again = make()
    await again.start()
    expect(again.def()).toMatchObject({ exclusiveWindows: [{ start: '22:00', end: '06:00' }], preemptGraceMin: 5 })
    again.dispose()
    await writeFile(join(dir, RESOURCES_FILE), '{oops')
    const broken = make()
    await broken.start()
    expect(broken.def()?.preemptGraceMin).toBe(15)
  })

  it('立即结束独占：持锁申请挂起，队列顺延到下一晚', async () => {
    const s = make()
    await s.start()
    await s.request('demo', ['TK-3', 'TK-4'], '性能测量')
    await s.decide('XR-1', 'approve')
    await advanceTo(s, t(21))
    await s.endExclusiveNow()
    expect(s.isShared()).toBe(true)
    expect(s.snapshot().requests.map((r) => [r.status, r.notBefore])).toEqual([
      ['suspended', new Date(t(20, 0, 1)).toISOString()],
      ['approved', new Date(t(20, 0, 1)).toISOString()]
    ])
  })

  it('调整队列顺序', async () => {
    const s = make()
    await s.start()
    await s.request('demo', ['TK-3', 'TK-4'], '性能测量')
    await s.decide('XR-1', 'approve')
    await s.reorder(LOCAL_COMPUTE, ['XR-2', 'XR-1'])
    await advanceTo(s, t(21))
    expect(s.stateOf().request).toBe('XR-2')
    await expect(s.reorder(LOCAL_COMPUTE, ['XR-2'])).rejects.toThrow(/全部申请/)
  })
})

describe('独占时段三种模式（TK-583）', () => {
  const approve = async (s: ResourceService, tasks: string[] = ['TK-3']): Promise<void> => {
    const rs = await s.request('demo', tasks, '性能测量')
    await s.decide(rs[0].batch, 'approve')
  }
  const setMode = (s: ResourceService, availability: 'always' | 'never' | 'window'): Promise<unknown> => s.updateDef(LOCAL_COMPUTE, { availability })
  const claim = { resource: LOCAL_COMPUTE, mode: 'exclusive' as const }

  it('没有模式字段的旧定义按固定时段处理', async () => {
    await writeFile(join(dir, RESOURCES_FILE), JSON.stringify([{ id: LOCAL_COMPUTE, exclusiveWindows: [{ start: '20:00', end: '08:00' }] }]))
    const s = make()
    await s.start()
    await approve(s)
    expect(kinds()).toEqual([])
    await advanceTo(s, t(20))
    expect(kinds()).toEqual(['yieldStart', 'grant'])
  })

  it('随时：不看时段立刻授锁，没有结束时间，不提醒、不挂起；重启后保持', async () => {
    const s = make()
    await s.start()
    await setMode(s, 'always')
    await approve(s)
    expect(kinds()).toEqual(['yieldStart', 'grant'])
    expect(s.stateOf()).toMatchObject({ phase: 'exclusive', request: 'XR-1' })
    expect(s.stateOf().windowEnd).toBeUndefined()
    expect(s.gate('other', { id: 'TK-9' })).toBe('资源被独占（任务完成后释放）')
    await advanceTo(s, t(9, 0, 1))
    expect(kinds()).toEqual(['yieldStart', 'grant'])
    s.dispose()
    const b = make()
    await b.start()
    expect(b.def()?.availability).toBe('always')
    expect(b.stateOf()).toMatchObject({ phase: 'exclusive', request: 'XR-1' })
    expect(kinds()).toEqual(['yieldStart', 'grant'])
  })

  it('随时下「从明晚开始」仍然有效', async () => {
    const s = make()
    await s.start()
    await setMode(s, 'always')
    await s.request('demo', ['TK-3'], 'x')
    await s.decide('XR-1', 'approveFromNextNight')
    expect(kinds()).toEqual([])
    await advanceTo(s, t(20, 0, 1))
    expect(kinds()).toEqual(['yieldStart', 'grant'])
  })

  it('禁止：不授权，申请留在队列；切回固定时段后照常', async () => {
    const s = make()
    await s.start()
    await setMode(s, 'never')
    await approve(s)
    await advanceTo(s, t(21))
    expect(kinds()).toEqual([])
    expect(s.gate('demo', { id: 'TK-3', resources: [claim] })).toBe('独占申请 XR-1 已批准，已禁止独占，等解除')
    await setMode(s, 'window')
    expect(kinds()).toEqual(['yieldStart', 'grant'])
  })

  it('禁止、随时下不发「已顺延」，切回固定时段也不补发', async () => {
    const s = make()
    await s.start()
    await setMode(s, 'never')
    await s.request('demo', ['TK-3'], 'x')
    await advanceTo(s, t(9, 0, 1))
    await setMode(s, 'always')
    await setMode(s, 'window')
    expect(kinds()).toEqual([])
  })

  it('随时下任务因别的原因挂起：只通知一次；能执行过之后再挂起才再通知', async () => {
    let blocked = true
    const s = make({ taskStates: async (rs) => Object.fromEntries(rs.map((r) => [r.id, blocked ? { state: 'blocked' as const, detail: '等讨论' } : { state: 'ok' as const }])) })
    await s.start()
    await setMode(s, 'always')
    holders = 1
    await approve(s)
    await advanceTo(s, t(13))
    await advanceTo(s, t(9, 0, 1))
    expect(kinds()).toEqual(['taskSkipped'])
    blocked = false
    await s.tick()
    expect(kinds()).toEqual(['taskSkipped', 'yieldStart'])
    await setMode(s, 'never') // 取消让出
    blocked = true
    await setMode(s, 'always')
    expect(kinds()).toEqual(['taskSkipped', 'yieldStart', 'release', 'taskSkipped'])
  })

  it('让出中切到禁止：取消让出并释放', async () => {
    const s = make()
    await s.start()
    holders = 1
    await setMode(s, 'always')
    await approve(s)
    expect(s.stateOf().phase).toBe('yielding')
    await setMode(s, 'never')
    expect(kinds()).toEqual(['yieldStart', 'release'])
    expect(s.isShared()).toBe(true)
    expect(s.snapshot().requests[0].status).toBe('approved')
  })

  it('独占中切到随时：不再有结束时间', async () => {
    const s = make()
    await s.start()
    await approve(s)
    await advanceTo(s, t(21))
    expect(s.stateOf().windowEnd).toBe(new Date(t(8, 0, 1)).toISOString())
    await setMode(s, 'always')
    expect(s.stateOf().windowEnd).toBeUndefined()
    await advanceTo(s, t(9, 0, 1))
    expect(kinds()).toEqual(['yieldStart', 'grant'])
    expect(s.stateOf().phase).toBe('exclusive')
  })

  it('独占中切到禁止：按原结束时间继续，到点挂起后不再授权', async () => {
    const s = make()
    await s.start()
    await approve(s)
    await advanceTo(s, t(21))
    await setMode(s, 'never')
    expect(s.stateOf()).toMatchObject({ phase: 'exclusive', windowEnd: new Date(t(8, 0, 1)).toISOString() })
    await advanceTo(s, t(8, 0, 1))
    expect(kinds().slice(-2)).toEqual(['windowEnd', 'release'])
    await advanceTo(s, t(21, 0, 1))
    expect(s.isShared()).toBe(true)
  })

  it('随时的独占切到固定时段：时段内到本时段结束；时段外做完为止，之后等下一时段', async () => {
    const s = make()
    await s.start()
    await setMode(s, 'always')
    await approve(s, ['TK-3', 'TK-4'])
    await setMode(s, 'window') // 12:00，时段外
    expect(s.stateOf()).toMatchObject({ phase: 'exclusive', request: 'XR-1' })
    expect(s.stateOf().windowEnd).toBeUndefined()
    await advanceTo(s, t(13))
    expect(s.stateOf().phase).toBe('exclusive')
    await s.taskChanged('demo', { id: 'TK-3', status: 'done' })
    expect(s.isShared()).toBe(true)
    await advanceTo(s, t(20))
    expect(s.stateOf()).toMatchObject({ phase: 'exclusive', request: 'XR-2', windowEnd: new Date(t(8, 0, 1)).toISOString() })
    await setMode(s, 'always')
    await setMode(s, 'window') // 20:00，时段内
    expect(s.stateOf().windowEnd).toBe(new Date(t(8, 0, 1)).toISOString())
  })

  it('随时下立即结束独占：自动切到禁止，不再授权', async () => {
    const s = make()
    await s.start()
    await setMode(s, 'always')
    await approve(s)
    await s.endExclusiveNow()
    expect(s.def()?.availability).toBe('never')
    expect(s.isShared()).toBe(true)
    expect(s.snapshot().requests[0]).toMatchObject({ status: 'suspended', note: '用户立即结束独占' })
    expect(s.snapshot().requests[0].notBefore).toBeUndefined()
    expect(kinds()).toEqual(['yieldStart', 'grant', 'release'])
  })

  it('拒绝未知模式', async () => {
    const s = make()
    await s.start()
    await expect(s.updateDef(LOCAL_COMPUTE, { availability: 'sometimes' as 'always' })).rejects.toThrow(/独占时段/)
  })
})
