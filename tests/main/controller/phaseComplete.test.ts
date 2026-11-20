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
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phasecomplete-'))
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
  const ctx = { activated: true, cfg: { slug: 'p' }, board, events, sessionNames: { architect: 'p-architect' } }
  svc = new TaskCycleService({ contexts: new Map([['p', ctx]]) } as unknown as TaskCycleServiceHost)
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
