import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { startTaskNow, type StartNowDeps } from '../../../src/main/controller/startNow'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { planDispatch } from '../../../src/shared/dispatchRules'
import type { ResourceSnapshot } from '../../../src/shared/resources'
import type { DispatchWait } from '../../../src/shared/taskWait'
import type { Task } from '../../../src/shared/types'

/** 2026-11-17 12:00（本机时区） */
const NOW = new Date(2026, 10, 17, 12, 0).getTime()
const at = (h: number): string => new Date(2026, 10, 17, h, 0).toISOString()

let board: BoardStore
let resources: ResourceSnapshot
let dispatch: DispatchWait | undefined
let deps: StartNowDeps

const emptyResources = (): ResourceSnapshot => ({ resources: [], states: [], requests: [], history: [], mutexes: [], conditions: [] })
const create = (o: Partial<Parameters<BoardStore['createTask']>[0]> = {}): Promise<Task> => board.createTask({ title: 't', body: 'b', priority: 'P1', createdBy: 'a', ...o })
const discussion = async (): Promise<string> => (await board.createDiscussion({ title: 'd', body: 'b', needsUser: false, createdBy: 'a' })).id
/** 按派单规则，此刻能不能派给空闲的 worker */
const dispatchable = async (id: string): Promise<boolean> =>
  planDispatch({ now: NOW, tasks: await board.listTasks(), phases: await board.listPhases(), workers: [{ name: 'w', tier: 'M', status: 'idle' }, { name: 'h', tier: 'H', status: 'idle' }] }).assignments.some((a) => a.taskId === id)

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-start-now-'))
  board = new BoardStore(dir, new EventLog(dir))
  resources = emptyResources()
  dispatch = undefined
  deps = { board, project: 'demo', resources: () => resources, dispatch: () => dispatch, now: () => NOW }
})

describe('现在就做：可以直接跳过的', () => {
  it('某个时间：清掉时间，写进展，随后可以派单', async () => {
    const { id } = await create()
    await board.updateTask(id, 'a', { notBefore: at(18) })
    expect(await startTaskNow(deps, id, [])).toEqual({ status: 'started' })
    const t = await board.getTask(id)
    expect(t.notBefore).toBeUndefined()
    expect(t.body).toContain('user：用户要求现在就做，跳过了：到今天 18:00')
    expect(await dispatchable(id)).toBe(true)
  })

  it('每天的时段：时段保留，只跳过这一次', async () => {
    const { id } = await create({ schedule: { window: '18:00-09:00' } })
    expect(await startTaskNow(deps, id, [])).toEqual({ status: 'started' })
    const t = await board.getTask(id)
    expect(t.schedule).toEqual({ window: '18:00-09:00', skipUntil: at(18) })
    expect(t.body).toContain('只跳过这一次')
    expect(await dispatchable(id)).toBe(true)
  })

  it('阶段未开始：只放行这个任务，阶段不变；换到别的阶段后重新按阶段等', async () => {
    const p2 = await board.createPhase({ title: 'x', goal: '', actor: 'a' })
    const p3 = await board.createPhase({ title: 'y', goal: '', actor: 'a' })
    const { id } = await create({ phase: p2.id })
    const other = await create({ phase: p2.id })
    expect(await startTaskNow(deps, id, [])).toEqual({ status: 'started' })
    expect((await board.listPhases()).every((p) => p.status === 'planned')).toBe(true)
    expect(await dispatchable(id)).toBe(true)
    expect(await dispatchable(other.id)).toBe(false)
    await expect(board.dispatchTask(id, 'w')).resolves.toMatchObject({ status: 'in_progress' })
    expect((await board.getTask(id)).phaseReleased).toBe(p2.id)
    await board.updateTask(id, 'a', { phase: p3.id })
    expect((await board.getTask(id)).phaseReleased).toBeUndefined()
  })

  it('刚被释放的任务不再为原负责人留 15 分钟', async () => {
    const { id } = await create()
    await board.dispatchTask(id, 'w9')
    await board.updateTask(id, 'w9', { status: 'todo', note: '等夜里', notBefore: at(18) })
    await startTaskNow(deps, id, [])
    const t = await board.getTask(id)
    expect([t.lastAssignee, t.unassignedAt, t.pausedReason]).toEqual(['w9', undefined, undefined])
  })
})

describe('现在就做：要先确认的', () => {
  it('话题没定论、写了原因的事：先返回还没满足什么，确认后开始；对账不再放回等待', async () => {
    const d = await discussion()
    const { id } = await create()
    await board.updateTask(id, 'a', { status: 'blocked', waitFor: { discussions: [d], reason: '等外部结论' } })
    const first = await startTaskNow(deps, id, [])
    expect(first).toMatchObject({ status: 'confirm', items: [{ text: `等 ${d} 定论` }, { text: '等外部结论' }] })
    expect((await board.getTask(id)).status).toBe('blocked')

    const seen = first.status === 'confirm' ? first.items.map((i) => i.key) : []
    expect(await startTaskNow(deps, id, seen)).toEqual({ status: 'started' })
    await board.reconcileBlocked()
    const t = await board.getTask(id)
    expect([t.status, t.blockedOn, t.discussions]).toEqual(['todo', undefined, [d]])
    expect(t.body).toContain(`跳过了：等 ${d} 定论；等外部结论`)
    expect(t.body).toContain('不要再按之前进展里的等待时间或条件暂停')
    expect(await dispatchable(id)).toBe(true)
  })

  it('用户确认之后又多了一件事：重新提示，不按旧的确认开始', async () => {
    const { id } = await create()
    await board.updateTask(id, 'a', { status: 'blocked', waitFor: { reason: '原因一' } })
    const first = await startTaskNow(deps, id, [])
    await board.updateTask(id, 'a', { waitFor: { reason: '原因二' } })
    const seen = first.status === 'confirm' ? first.items.map((i) => i.key) : []
    expect(await startTaskNow(deps, id, seen)).toMatchObject({ status: 'confirm', items: [{ text: '等：原因二' }] })
    expect((await board.getTask(id)).status).toBe('blocked')
  })

  it('同时在等已空闲的互斥资源：只去掉原因，仍由 app 授予后开始', async () => {
    resources.mutexes = [{ id: 'MX-1', host: 'local', kind: 'mutex', name: '本地栈', usage: '', remindAfterMin: 120, queue: [] }]
    const { id } = await create()
    await board.updateTask(id, 'a', { status: 'blocked', waitFor: { resources: ['MX-1'], reason: '等外部结论' } })
    expect(await startTaskNow(deps, id, ['reason:等外部结论'])).toEqual({ status: 'started' })
    expect(await board.getTask(id)).toMatchObject({ status: 'blocked', blockedOn: { resources: ['MX-1'] } })
    expect((await board.getTask(id)).blockedOn?.reason).toBeUndefined()
  })
})

describe('现在就做：不能跳过的', () => {
  it('前面的任务没完成：列出在等哪个，其他等待也不动', async () => {
    const dep = await create()
    const { id } = await create({ dependsOn: [dep.id] })
    await board.updateTask(id, 'a', { waitFor: { reason: '等外部结论' } })
    expect(await startTaskNow(deps, id, ['reason:等外部结论'])).toMatchObject({ status: 'blocked', items: [{ kind: 'dependency', ref: dep.id }] })
    expect(await board.getTask(id)).toMatchObject({ status: 'blocked', blockedOn: { reason: '等外部结论' } })
  })

  it('点击时资源刚被别人占用、额度刚用完：按最新状态拒绝', async () => {
    const { id } = await create({ resources: [{ resource: 'MX-1', mode: 'exclusive' }] })
    await board.updateTask(id, 'a', { notBefore: at(18) })
    resources.mutexes = [{ id: 'MX-1', host: 'local', kind: 'mutex', name: '本地栈', usage: '', remindAfterMin: 120, queue: [], holder: { resource: 'MX-1', project: 'demo', task: 'TK-9', worker: 'w', acquiredAt: at(11) } }]
    expect(await startTaskNow(deps, id, [])).toMatchObject({ status: 'blocked', items: [{ text: '等本地栈：TK-9 正在使用' }] })
    expect((await board.getTask(id)).notBefore).toBe(at(18))
    resources.mutexes = [{ ...resources.mutexes[0], holder: undefined }]
    dispatch = { text: '限额中，18:30 重置', kind: 'quota' }
    expect(await startTaskNow(deps, id, [])).toMatchObject({ status: 'blocked', items: [{ kind: 'quota', text: '额度用完，18:30 重置' }] })
  })

  it('核对之后、写入之前任务变了：按新状态重新核对', async () => {
    const dep = await create()
    const { id } = await create()
    await board.updateTask(id, 'a', { notBefore: at(18) })
    let raced = false
    const racing: StartNowDeps = {
      ...deps,
      beforeWrite: async () => {
        if (raced) return
        raced = true
        await board.updateTask(id, 'a', { dependsOn: [dep.id] })
      }
    }
    expect(await startTaskNow(racing, id, [])).toMatchObject({ status: 'blocked', items: [{ ref: dep.id }] })
    expect((await board.getTask(id)).notBefore).toBe(at(18))
  })

  it('已经开工、没有在等条件的任务说明原因', async () => {
    const { id } = await create()
    await expect(startTaskNow(deps, id, [])).rejects.toThrow('排队等空闲的 worker')
    await board.dispatchTask(id, 'w')
    await expect(startTaskNow(deps, id, [])).rejects.toThrow('已经开始')
  })
})
