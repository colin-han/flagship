import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TaskCycleService, type TaskCycleServiceHost } from '../../../src/main/controller/taskCycle'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'

let dir: string
let events: EventLog
let board: BoardStore
let svc: TaskCycleService
let injected: Array<{ to: string; key: string; text: string }>
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phasecomplete-'))
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
  const ctx = { activated: true, cfg: { slug: 'p' }, board, events, sessionNames: { architect: 'p-architect' } }
  injected = []
  const injectorFor = (_c: unknown, to: string): { enqueueOnce: (key: string, text: string) => void } => ({ enqueueOnce: (key, text) => void injected.push({ to, key, text }) })
  svc = new TaskCycleService({ contexts: new Map([['p', ctx]]), injectorFor } as unknown as TaskCycleServiceHost)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const finish = async (id: string): Promise<void> => {
  await board.dispatchTask(id, 'w1')
  await board.claimTask(id, 'w1', `task/${id}`)
  await board.updateTask(id, 'w1', { status: 'review' })
  await board.updateTask(id, 'rv', { status: 'merged' })
}
const mkT = (title: string, phase?: string): Promise<{ id: string }> => board.createTask({ title, body: 'b', priority: 'P1', createdBy: 'pm', ...(phase ? { phase } : {}) })

describe('阶段完成检测（TK-182）', () => {
  it('阶段内任务全部收尾 → 建一条 needs-user 讨论并订阅 architect，只通知一次', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
    await board.createPhase({ title: '二', goal: 'g', actor: 'a' })
    await mkT('A', 'P-1')
    await mkT('B', 'P-1')
    await finish('TK-1')
    await svc.checkPhases()
    expect(await board.listDiscussions()).toEqual([])
    await finish('TK-2')
    await svc.checkPhases()
    const ds = await board.listDiscussions()
    expect(ds).toHaveLength(1)
    expect(ds[0].title).toContain('P-1 已完成')
    expect(ds[0].status).toBe('needs-user')
    expect(ds[0].quick).toBe(true) // app 发起的确认讨论一律是「确认」类（D-98）
    expect(ds[0].subscribers).toContain('p-architect')
    expect((await board.getPhase('P-1')).completionNotifiedAt).toBeDefined()
    await svc.checkPhases()
    expect(await board.listDiscussions()).toHaveLength(1)
  })

  it('"随时"任务（无阶段）不影响判定；planned 阶段与没有任务的 active 阶段都不触发', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
    const free = await mkT('随时')
    await finish(free.id)
    await svc.checkPhases()
    expect(await board.listDiscussions()).toEqual([])
    await mkT('未收尾', 'P-1')
    await svc.checkPhases()
    expect(await board.listDiscussions()).toEqual([])
  })
})

describe('压力段门槛（D-89 / TK-438）', () => {
  it('阶段任务都收尾但压力段未清零（待跑 / 修复中）：不判定完成；清零后照常通知', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active', autoAdvance: true })
    await mkT('A', 'P-1')
    await finish('TK-1')
    await board.updateTask('TK-1', 'app', { stressPending: { at: '2026-12-01T00:00:00Z' } })
    await svc.checkPhases()
    expect(injected).toEqual([])
    await board.updateTask('TK-1', 'app', { stressPending: null })
    const fix = await board.createTask({ title: '修复压力段', body: 'b', priority: 'P0', createdBy: 'app', stressCheck: true, stressFix: { run: 1, failedTests: ['x'] } })
    await svc.checkPhases()
    expect(injected).toEqual([])
    await finish(fix.id)
    await svc.checkPhases()
    expect(injected.map((x) => x.key)).toEqual(['phase-auto:P-1'])
  })
})

describe('阶段自动进入下一阶段（TK-233）', () => {
  it('开关关闭：行为不变（建讨论，不向 architect 注入核对事件）', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
    await board.createPhase({ title: '二', goal: 'g', actor: 'a' })
    await mkT('A', 'P-1')
    await finish('TK-1')
    await svc.checkPhases()
    expect(await board.listDiscussions()).toHaveLength(1)
    expect(injected).toEqual([])
  })

  it('开关打开：不建讨论，向 architect 注入核对事件（含统计与下一阶段），只通知一次并记录事件', async () => {
    await board.createPhase({ title: '一', goal: '退出标准', actor: 'a', status: 'active', autoAdvance: true })
    await board.createPhase({ title: '二', goal: 'g', actor: 'a' })
    await mkT('A', 'P-1')
    await mkT('B', 'P-1')
    await finish('TK-1')
    await svc.checkPhases()
    expect(injected).toEqual([]) // 还没全部结束
    await finish('TK-2')
    await svc.checkPhases()
    await svc.checkPhases()
    expect(await board.listDiscussions()).toEqual([])
    expect(injected).toHaveLength(1)
    expect(injected[0]).toMatchObject({ to: 'p-architect', key: 'phase-auto:P-1' })
    expect(injected[0].text).toContain('P-1 任务已全部结束（已开启自动进入下一阶段），请核对退出标准')
    expect(injected[0].text).toContain('下一阶段：P-2 二')
    expect(injected[0].text).toContain('计划内完成 2 个')
    expect((await board.getPhase('P-1')).completionNotifiedAt).toBeDefined()
    expect((await events.list()).some((e) => e.kind === 'phase_updated' && e.text.includes('已通知 architect 核对退出标准'))).toBe(true)
  })

  it('核对未达标、architect 在本阶段补了任务：任务全部结束后再次注入核对事件（TK-237）', async () => {
    await board.createPhase({ title: '一', goal: '退出标准', actor: 'a', status: 'active', autoAdvance: true })
    await mkT('A', 'P-1')
    await finish('TK-1')
    await svc.checkPhases()
    expect(injected).toHaveLength(1)
    expect((await board.getPhase('P-1')).completionNotifiedAt).toBeDefined()
    // 补了新任务（未结束）：下一轮检测清掉"已通知"标记，但还不注入
    const added = await mkT('补测试', 'P-1')
    await svc.checkPhases()
    expect((await board.getPhase('P-1')).completionNotifiedAt).toBeUndefined()
    expect(injected).toHaveLength(1)
    // 新任务全部结束：再次注入核对事件，且只注入一次
    await finish(added.id)
    await svc.checkPhases()
    await svc.checkPhases()
    expect(injected).toHaveLength(2)
    expect(injected[1]).toMatchObject({ to: 'p-architect', key: 'phase-auto:P-1' })
    expect(injected[1].text).toContain('计划内完成 2 个')
    expect((await board.getPhase('P-1')).completionNotifiedAt).toBeDefined()
  })

  it('开关关闭的阶段：通知后补任务不会清标记（保持只通知一次）', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active' })
    await mkT('A', 'P-1')
    await finish('TK-1')
    await svc.checkPhases()
    await mkT('补', 'P-1')
    await svc.checkPhases()
    expect((await board.getPhase('P-1')).completionNotifiedAt).toBeDefined()
    expect(await board.listDiscussions()).toHaveLength(1)
  })

  it('architect 核对后切换：下一阶段变 active，时间线记「自动进入（autoAdvance）」', async () => {
    await board.createPhase({ title: '一', goal: 'g', actor: 'a', status: 'active', autoAdvance: true })
    await board.createPhase({ title: '二', goal: 'g', actor: 'a' })
    await mkT('A', 'P-1')
    await finish('TK-1')
    await svc.checkPhases()
    await board.updatePhase('P-1', 'p-architect', { status: 'done', summary: '逐条核对：全部达成' })
    await board.updatePhase('P-2', 'p-architect', { status: 'active' })
    expect((await board.getPhase('P-2')).status).toBe('active')
    expect((await events.list()).some((e) => e.ref === 'P-2' && e.text.includes('自动进入（autoAdvance，接续 P-1）'))).toBe(true)
  })
})
