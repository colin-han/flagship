import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HANDOFF_GRACE_MS, MUTEX_CHECK_RETRY_MS } from '../../../src/main/controller/mutexOps'
import { ResourceOps, type ResourceOpsHost } from '../../../src/main/controller/resourceOps'
import { TaskCycleService, type TaskCycleServiceHost } from '../../../src/main/controller/taskCycle'
import type { ProjectContext } from '../../../src/main/controller/types'
import { whenLocksIdle } from '../../../src/main/store/atomicFile'
import { SleepLedger } from '../../../src/main/proc/awakeClock'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { MutexCheckResult, MutexView } from '../../../src/shared/mutexResources'
import { WINDOW_END_REASON } from '../../../src/shared/resources'
import type { SessionStatus, Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { waitFor } from '../../helpers/waitFor'

/**
 * 互斥资源（TK-544，docs/requirements/mutex-resources.md §9）：两个项目共用一份占用与队列，
 * 走真实的 BoardStore、锁文件与派单循环，只替换会话与检查命令。
 */

interface Proj {
  slug: string
  ctx: ProjectContext
  board: BoardStore
  status: Map<string, SessionStatus>
}

let dir: string
let clock: ManualClock
let projects: Map<string, Proj>
let contexts: Map<string, ProjectContext>
let injected: { slug: string; to: string; key: string; text: string }[]
let alerts: { slug: string; session: string; label: string; detail: string }[]
let check: ((command: string) => Promise<MutexCheckResult>) | undefined
let checks: number
let ops: ResourceOps
let cycle: TaskCycleService
let sleeps: SleepLedger
let opened: ResourceOps[]

function makeProject(slug: string, workers: string[]): Proj {
  const pdir = join(dir, slug)
  const events = new EventLog(pdir)
  const board = new BoardStore(pdir, events)
  const status = new Map<string, SessionStatus>(workers.map((w) => [`${slug}-${w}`, 'idle']))
  const ctx = {
    activated: true,
    cfg: { slug, name: slug, sessions: workers.map((role) => ({ role, model: 'opus', modelProvider: 'claude-official', kind: 'worker', cwd: 'worktree' })) },
    board,
    events,
    sessionNames: { architect: `${slug}-architect`, ...Object.fromEntries(workers.map((w) => [w, `${slug}-${w}`])) },
    sessions: { list: () => [...status].map(([name, st]) => ({ name, status: st })) },
    parentTasks: { check: async () => undefined, gate: async () => undefined },
    appMerge: { active: undefined, yieldResource: () => undefined, kick: () => undefined },
    mergeDefer: { tick: async () => undefined, defer: () => undefined },
    checkSetup: { working: false, yieldResource: () => undefined, tick: async () => undefined },
    fullTest: { working: false, yieldResource: () => undefined, tick: async () => undefined }
  } as unknown as ProjectContext
  const p = { slug, ctx, board, status }
  projects.set(slug, p)
  contexts.set(slug, ctx)
  // 与 app 一致：任务事件触发派单检查
  events.on('event', (e) => {
    if (e.kind === 'task_updated' || e.kind === 'merge_result' || e.kind === 'merge_requested') void cycle.checkDispatch()
  })
  return p
}

/** 新建一套控制器（同一数据目录再建一次 = app 重启） */
async function boot(): Promise<void> {
  sleeps = new SleepLedger(clock.now)
  const host = {
    contexts,
    sleeps,
    baseEnv: {},
    deps: {
      paths: { dataDir: join(dir, 'data') },
      settings: {},
      now: clock.now,
      resourceClock: { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      host: { broadcast: () => undefined },
      mutexCheck: async (c: string) => {
        checks += 1
        return check ? check(c) : { status: 'idle' }
      }
    },
    deliver: (ctx: ProjectContext, to: string, key: string, text: string) => void injected.push({ slug: ctx.cfg.slug, to, key, text }),
    notifyAssigned: (ctx: ProjectContext, id: string, to: string) => void injected.push({ slug: ctx.cfg.slug, to, key: `assigned:${id}`, text: id }),
    reportWatchdog: (r: (typeof alerts)[number]) => void alerts.push(r),
    terminals: { writeOrQueue: () => undefined },
    notifier: { notify: () => undefined },
    autoRestartStale: () => false,
    quota: { waitText: () => undefined },
    overview: { changed: () => undefined },
    checkDispatch: () => cycle.checkDispatch()
  }
  const h = host as unknown as Record<string, unknown>
  ops = new ResourceOps(h as unknown as ResourceOpsHost)
  h.resources = ops
  cycle = new TaskCycleService(h as unknown as TaskCycleServiceHost)
  h.taskCycle = cycle
  opened.push(ops)
  await ops.start()
}

const view = (id = 'MX-1'): MutexView => ops.snapshot().mutexes?.find((v) => v.id === id) as MutexView
const holderText = (id = 'MX-1'): string | undefined => (view(id).holder ? `${view(id).holder?.project} ${view(id).holder?.task}` : undefined)
const queueText = (id = 'MX-1'): string[] => view(id).queue.map((w) => `${w.project} ${w.task}`)
const mk = (p: Proj, title: string, extra: Partial<Parameters<BoardStore['createTask']>[0]> = {}): Promise<Task> => p.board.createTask({ title, body: 'b', priority: 'P1', createdBy: 'pm', level: 1, ...extra })
const get = (p: Proj, id: string): Promise<Task> => p.board.getTask(id)

/** 等正在进行的派单检查（含被触发的下一轮）与写盘都结束 */
const idle = async (): Promise<void> => {
  const c = cycle as unknown as { checkingDispatch: boolean }
  do {
    await whenLocksIdle()
    await new Promise((r) => setImmediate(r))
  } while (c.checkingDispatch)
}
/** 新建任务并直接派给指定 worker、确认（会话变忙）；期间让项目的 worker 都离线，免得 app 自动派走 */
async function begin(p: Proj, title: string, worker: string, extra: Partial<Parameters<BoardStore['createTask']>[0]> = {}): Promise<Task> {
  const before = new Map(p.status)
  for (const k of p.status.keys()) p.status.set(k, 'offline')
  await idle()
  const name = `${p.slug}-${worker}`
  const t = await mk(p, title, extra)
  await p.board.dispatchTask(t.id, name)
  await p.board.claimTask(t.id, name, `task/${t.id}`)
  await idle()
  for (const [k, v] of before) p.status.set(k, k === name ? 'busy' : v)
  return t
}
const acquire = (p: Proj, id: string, worker: string, ref = 'MX-1'): ReturnType<ResourceOps['mutex']['acquire']> => ops.mutex.acquire(p.ctx, `${p.slug}-${worker}`, id, ref)
const release = (p: Proj, id: string, worker: string): Promise<string> => ops.mutex.release(p.ctx, `${p.slug}-${worker}`, id, 'MX-1')
/** 等派单检查把后续影响都处理完 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 2; i++) {
    await idle()
    await cycle.checkDispatch()
    await idle()
  }
}
/** 等条件成立，再等这一轮派单检查收尾（占用先写、随后才派单和通知，中间有短暂窗口） */
const until = async (fn: () => Promise<boolean> | boolean): Promise<void> => {
  await waitFor(async () => void expect(await fn()).toBe(true))
  await idle()
}

let a: Proj
let b: Proj
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mutex-'))
  // 看板写的是真实时间：时钟从 10 分钟前起步，推进几分钟不会让刚派出的任务被当成超时未确认
  clock = manualClock(Date.now() - 10 * 60_000)
  projects = new Map()
  contexts = new Map()
  injected = []
  alerts = []
  check = undefined
  checks = 0
  opened = []
  a = makeProject('a', ['w1', 'w2'])
  b = makeProject('b', ['w1'])
  await boot()
  await ops.mutex.createDef({ name: '本地栈', usage: '用 start 启动，用 stop 关闭' })
})
afterEach(async () => {
  for (const o of opened) o.dispose()
  await idle()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

/** a 的 TK-1 占着，b 的 TK-1 排队（worker 已收尾、空闲） */
async function heldAndQueued(): Promise<void> {
  await begin(a, '甲', 'w1')
  await begin(b, '乙', 'w1')
  expect((await acquire(a, 'TK-1', 'w1')).granted).toBe(true)
  expect((await acquire(b, 'TK-1', 'w1')).granted).toBe(false)
  b.status.set('b-w1', 'idle')
  await settle()
}

describe('申请、排队与恢复', () => {
  it('没人用立即拿到；重复申请幂等；按名称也能申请', async () => {
    await begin(a, '甲', 'w1')
    const r = await acquire(a, 'TK-1', 'w1', '本地栈')
    expect(r.granted).toBe(true)
    expect(r.text).toContain('用 start 启动')
    expect((await acquire(a, 'TK-1', 'w1')).granted).toBe(true)
    expect(holderText()).toBe('a TK-1')
  })

  it('两个项目先后申请：后者挂起、清空负责人，worker 能接别的任务；前者释放后自动恢复并派单', async () => {
    await heldAndQueued()
    const t = await get(b, 'TK-1')
    expect(t.status).toBe('blocked')
    expect(t.assignee).toBeUndefined()
    expect(t.blockedOn?.resources).toEqual(['MX-1'])
    expect(ops.mutex.waitText('b', 'TK-1')).toBe('等本地栈：a TK-1 正在使用')
    await mk(b, '别的活')
    await settle()
    expect((await get(b, 'TK-2')).assignee).toBe('b-w1')
    await b.board.claimTask('TK-2', 'b-w1', 'task/2')
    await b.board.updateTask('TK-2', 'b-w1', { status: 'done' })

    await release(a, 'TK-1', 'w1')
    await until(async () => (await get(b, 'TK-1')).status === 'in_progress')
    expect(holderText()).toBe('b TK-1')
    expect(queueText()).toEqual([])
    expect(injected.some((i) => i.to === 'b-w1' && i.key === 'mutex-granted:TK-1:MX-1' && i.text.includes('用 stop 关闭'))).toBe(true)
  })

  it('只有负责人能申请 / 释放，任务须在执行中', async () => {
    await begin(a, '甲', 'w1')
    await expect(acquire(a, 'TK-1', 'w2')).rejects.toThrow('负责人')
    await expect(ops.mutex.release(a.ctx, 'a-w2', 'TK-1', 'MX-1')).rejects.toThrow('负责人')
    await expect(acquire(a, 'TK-1', 'w1', 'MX-9')).rejects.toThrow('没有互斥资源')
    await a.board.updateTask('TK-1', 'a-w1', { status: 'review' })
    await expect(acquire(a, 'TK-1', 'w1')).rejects.toThrow('执行中')
  })

  it('并发申请只有一个拿到，另一个挂起并在队列里', async () => {
    for (const [p, w] of [[a, 'w1'], [b, 'w1']] as const) {
      await begin(p, 'x', w)
    }
    const rs = await Promise.all([acquire(a, 'TK-1', 'w1'), acquire(b, 'TK-1', 'w1')])
    expect(rs.filter((r) => r.granted)).toHaveLength(1)
    expect(view().queue).toHaveLength(1)
    const loser = rs[0].granted ? b : a
    expect((await get(loser, 'TK-1')).status).toBe('blocked')
  })

  it('释放与申请交错：不论谁先，申请者最终都会拿到，不会漏掉唤醒', async () => {
    await begin(a, '甲', 'w1')
    await begin(b, '乙', 'w1')
    await acquire(a, 'TK-1', 'w1')
    const [r] = await Promise.all([acquire(b, 'TK-1', 'w1'), release(a, 'TK-1', 'w1')])
    if (!r.granted) b.status.set('b-w1', 'idle')
    await settle()
    await until(() => holderText() === 'b TK-1')
    expect((await get(b, 'TK-1')).status).toBe('in_progress')
  })

  it('已占着一个再申请另一个拿不到：两个一起排队，占着的先放出来', async () => {
    await ops.mutex.createDef({ name: '录屏' })
    await begin(a, '甲', 'w1')
    await begin(b, '乙', 'w1')
    await acquire(a, 'TK-1', 'w1', 'MX-1')
    await acquire(b, 'TK-1', 'w1', 'MX-2')
    const r = await acquire(b, 'TK-1', 'w1', 'MX-1')
    expect(r.granted).toBe(false)
    expect(r.text).toContain('「录屏」')
    expect(holderText('MX-2')).toBeUndefined()
    expect(queueText('MX-2')).toEqual(['b TK-1'])
    b.status.set('b-w1', 'idle')
    await release(a, 'TK-1', 'w1')
    await until(() => holderText('MX-1') === 'b TK-1' && holderText('MX-2') === 'b TK-1')
  })
})

describe('派单', () => {
  it('没有合适的空闲 worker 时不授予，排在后面且能开工的先用', async () => {
    await heldAndQueued()
    await begin(a, '丙', 'w2')
    await acquire(a, 'TK-2', 'w2')
    a.status.set('a-w2', 'idle')
    expect(queueText()).toEqual(['b TK-1', 'a TK-2'])
    expect(ops.mutex.waitText('a', 'TK-2')).toBe('等本地栈：TK-1 正在使用，前面还有 1 个')
    b.status.set('b-w1', 'offline')
    await release(a, 'TK-1', 'w1')
    await until(() => holderText() === 'a TK-2')
    expect(queueText()).toEqual(['b TK-1'])
    expect((await get(b, 'TK-1')).status).toBe('blocked')
  })

  it('原负责人正忙别的任务：不等 15 分钟，直接派给其他 worker；空闲则优先派回', async () => {
    await begin(b, '乙', 'w1')
    await acquire(b, 'TK-1', 'w1')
    await begin(a, '甲', 'w1')
    await acquire(a, 'TK-1', 'w1')
    a.status.set('a-w1', 'idle')
    await settle()
    await begin(a, '别的活', 'w1')
    await release(b, 'TK-1', 'w1')
    await until(async () => (await get(a, 'TK-1')).assignee === 'a-w2')
  })

  it('原 worker 还在本轮里提交 WIP：最多等两分钟再派给别人', async () => {
    await begin(b, '乙', 'w1')
    await acquire(b, 'TK-1', 'w1')
    await begin(a, '甲', 'w1')
    clock.advance(Math.max(0, Date.now() - clock.now()))
    await acquire(a, 'TK-1', 'w1')
    await release(b, 'TK-1', 'w1')
    await settle()
    expect(holderText()).toBeUndefined()
    clock.advance(HANDOFF_GRACE_MS + 5_000)
    await until(async () => (await get(a, 'TK-1')).assignee === 'a-w2')
  })

  it('P0 先，其余先到先得；调整顺序后按新顺序', async () => {
    await begin(b, '占用者', 'w1')
    await acquire(b, 'TK-1', 'w1')
    await mk(a, '1', { resources: [{ resource: 'MX-1', mode: 'exclusive' }] })
    await mk(a, '2', { resources: [{ resource: 'MX-1', mode: 'exclusive' }] })
    await settle()
    await mk(a, '3', { priority: 'P0', resources: [{ resource: 'MX-1', mode: 'exclusive' }] })
    await settle()
    expect(queueText()).toEqual(['a TK-3', 'a TK-1', 'a TK-2'])
    await ops.mutex.reorder('MX-1', ['a:TK-2', 'a:TK-3', 'a:TK-1'])
    expect(queueText()).toEqual(['a TK-2', 'a TK-3', 'a TK-1'])
    await expect(ops.mutex.reorder('MX-1', ['a:TK-2'])).rejects.toThrow('全部任务')
    await a.board.updateTask('TK-1', 'pm', { priority: 'P0' })
    await settle()
    expect(queueText()).toEqual(['a TK-2', 'a TK-3', 'a TK-1'])
  })

  it('开工前就要：拿到才派单；依赖没满足的不排队；没拿到时显示在等什么', async () => {
    await heldAndQueued()
    await mk(a, '前置')
    await a.board.updateTask('TK-2', 'pm', { status: 'blocked', waitFor: { reason: '等人' } })
    await mk(a, '截图', { resources: [{ resource: 'MX-1', mode: 'exclusive' }] })
    await mk(a, '录制', { resources: [{ resource: 'MX-1', mode: 'exclusive' }], dependsOn: ['TK-2'] })
    await settle()
    expect((await get(a, 'TK-3')).status).toBe('todo')
    expect(queueText()).toEqual(['b TK-1', 'a TK-3'])
    expect(cycle.waits.get('a')?.['TK-3']?.text).toBe('等本地栈：TK-1 正在使用，前面还有 1 个')
    await release(a, 'TK-1', 'w1')
    await until(() => holderText() === 'b TK-1')
    await b.board.claimTask('TK-1', 'b-w1', 'task/1')
    await release(b, 'TK-1', 'w1')
    await until(async () => (await get(a, 'TK-3')).assignee === 'a-w2')
    expect(holderText()).toBe('a TK-3')
  })

  it('派单失败：退回占用，任务回到原排队位置，下次再派', async () => {
    await heldAndQueued()
    await mk(a, '后来的', { resources: [{ resource: 'MX-1', mode: 'exclusive' }] })
    a.status.set('a-w2', 'offline')
    await settle()
    const real = b.board.dispatchTask.bind(b.board)
    let fails = 0
    b.board.dispatchTask = async () => {
      fails += 1
      throw new Error('写盘失败')
    }
    b.status.set('b-w1', 'idle')
    await release(a, 'TK-1', 'w1')
    await until(() => fails > 0)
    // 失败期间每次检查都会再试；停住 worker 后看退回的结果
    b.status.set('b-w1', 'offline')
    await settle()
    await settle()
    expect(holderText()).toBeUndefined()
    expect(queueText()).toEqual(['b TK-1', 'a TK-2'])
    b.board.dispatchTask = real
    b.status.set('b-w1', 'idle')
    await settle()
    await until(() => holderText() === 'b TK-1')
  })

  it('两分钟没确认被收回：占用退回，任务回到原位', async () => {
    await heldAndQueued()
    await mk(a, '后来的', { resources: [{ resource: 'MX-1', mode: 'exclusive' }] })
    a.status.set('a-w2', 'offline')
    await settle()
    await release(a, 'TK-1', 'w1')
    await until(() => holderText() === 'b TK-1')
    clock.advance(Math.max(0, Date.now() - clock.now()) + 130_000)
    await settle()
    await settle()
    expect((await get(b, 'TK-1')).status).toBe('todo')
    expect(holderText()).toBeUndefined()
    expect(queueText()).toEqual(['b TK-1', 'a TK-2'])
  })

  it('两分钟里大部分时间在休眠：不收回派单（TK-579）', async () => {
    await heldAndQueued()
    await release(a, 'TK-1', 'w1')
    await until(() => holderText() === 'b TK-1')
    clock.advance(Math.max(0, Date.now() - clock.now()) + 20 * 60_000)
    sleeps.noteSleep(19 * 60_000)
    await cycle.checkDispatch()
    await settle()
    expect((await get(b, 'TK-1')).status).toBe('in_progress')
    clock.advance(130_000)
    await cycle.checkDispatch()
    await until(() => holderText() === undefined)
  })

  it('项目关闭：释放占用；排队的跳过并保留位置，重新打开后继续排', async () => {
    await heldAndQueued()
    await begin(a, '丙', 'w2')
    await acquire(a, 'TK-2', 'w2')
    a.status.set('a-w2', 'idle')
    contexts.delete('b')
    await release(a, 'TK-1', 'w1')
    await until(() => holderText() === 'a TK-2')
    expect(queueText()).toEqual(['b TK-1'])
    contexts.delete('a')
    await ops.mutex.projectClosed(a.ctx)
    expect(holderText()).toBeUndefined()
    contexts.set('b', b.ctx)
    await settle()
    await until(() => holderText() === 'b TK-1')
  })
})

describe('自动释放', () => {
  const leave: [string, (id: string) => Promise<unknown>][] = [
    ['请求合并', (id) => a.board.updateTask(id, 'a-w1', { status: 'review' })],
    ['挂起', (id) => a.board.updateTask(id, 'a-w1', { status: 'blocked', waitFor: { reason: '等别的' } })],
    ['取消', (id) => a.board.updateTask(id, 'pm', { status: 'cancelled' })],
    ['完成', (id) => a.board.updateTask(id, 'a-w1', { status: 'done' })],
    ['释放回待派单', (id) => a.board.updateTask(id, 'a-w1', { status: 'todo', note: '暂停', notBefore: new Date(clock.now() + 9e6).toISOString() })],
    ['升级难度', (id) => a.board.escalateTask(id, 'a-w1', { reason: '更难' })]
  ]
  it.each(leave)('%s时自动释放', async (_name, act) => {
    await begin(a, '甲', 'w1', { level: 2 })
    await acquire(a, 'TK-1', 'w1')
    await act('TK-1')
    await settle()
    await until(() => holderText() === undefined)
    expect(queueText()).toEqual([])
  })

  it('换人、负责人会话被删除时自动释放', async () => {
    await begin(a, '甲', 'w1')
    await acquire(a, 'TK-1', 'w1')
    delete (a.ctx.sessionNames as Record<string, string>)['w1']
    await settle()
    expect(holderText()).toBeUndefined()
  })

  it('强制释放：通知原使用者，交给下一个', async () => {
    await heldAndQueued()
    await ops.mutex.forceRelease('MX-1')
    await until(() => holderText() === 'b TK-1')
    expect(injected.some((i) => i.to === 'a-w1' && i.text.includes('强制释放'))).toBe(true)
  })

  it('被占用或有任务在等时不能删除；编号删除后不复用', async () => {
    await heldAndQueued()
    await expect(ops.mutex.removeDef('MX-1')).rejects.toThrow('正被')
    b.status.set('b-w1', 'offline')
    await release(a, 'TK-1', 'w1')
    await settle()
    await expect(ops.mutex.removeDef('MX-1')).rejects.toThrow('在等')
    await b.board.updateTask('TK-1', 'pm', { status: 'cancelled' })
    await settle()
    await ops.mutex.removeDef('MX-1')
    expect((await ops.mutex.createDef({ name: '新的' })).id).toBe('MX-2')
  })
})

describe('持久化', () => {
  it('重启后占用、队列、定义都保留，并继续授予', async () => {
    await heldAndQueued()
    ops.dispose()
    await boot()
    expect(view().usage).toContain('start')
    expect(holderText()).toBe('a TK-1')
    expect(queueText()).toEqual(['b TK-1'])
    await release(a, 'TK-1', 'w1')
    await until(() => holderText() === 'b TK-1')
  })

  it('旧锁文件（没有 mutex 字段）正常读取；修改本机资源设置不丢互斥资源', async () => {
    ops.dispose()
    await mkdir(join(dir, 'data'), { recursive: true })
    await writeFile(join(dir, 'data', 'resource-locks.json'), JSON.stringify({ version: 1, nextRequestId: 4, requests: [], states: [], history: [] }))
    await boot()
    expect(view().queue).toEqual([])
    await ops.service.updateDef('local:compute', { expiryWarnMin: 20 })
    const saved = JSON.parse(await readFile(join(dir, 'data', 'resources.json'), 'utf8')) as { id: string }[]
    expect(saved.map((d) => d.id)).toEqual(['local:compute', 'MX-1'])
  })

  it('入队后、挂起前崩溃：重启对账清掉孤立的排队，不留中间状态', async () => {
    await begin(a, '甲', 'w1')
    await ops.service.mutateMutex((m) => void m.queue.push({ resource: 'MX-1', project: 'a', task: 'TK-1', cls: 2, priority: 'P1', pos: 1, enqueuedAt: new Date(clock.now()).toISOString() }))
    ops.dispose()
    await boot()
    await settle()
    expect(queueText()).toEqual([])
  })
})

describe('占用检查', () => {
  beforeEach(async () => {
    await ops.mutex.updateDef('MX-1', { checkCommand: 'check-stack' })
  })

  it('没有任务申请时不运行；中途申请时占用按拿不到处理，每分钟重试，空闲后自动授予', async () => {
    await settle()
    expect(checks).toBe(0)
    check = async () => ({ status: 'busy', detail: 'port 8080 in use' })
    await begin(a, '甲', 'w1')
    const r = await acquire(a, 'TK-1', 'w1')
    expect(r.granted).toBe(false)
    expect(r.text).toContain('port 8080 in use')
    a.status.set('a-w1', 'idle')
    await settle()
    expect(checks).toBe(1)
    clock.advance(MUTEX_CHECK_RETRY_MS + 1000)
    await until(() => checks === 2)
    await settle()
    expect(holderText()).toBeUndefined()
    check = async () => ({ status: 'idle' })
    clock.advance(MUTEX_CHECK_RETRY_MS + 1000)
    await until(() => holderText() === 'a TK-1')
    expect((await get(a, 'TK-1')).status).toBe('in_progress')
  })

  it('刚释放但仍占用：只通知上一个使用者一次，暂不授予', async () => {
    await heldAndQueued()
    check = async () => ({ status: 'busy' })
    await release(a, 'TK-1', 'w1')
    await until(() => injected.some((i) => i.key.startsWith('mutex-still-busy')))
    clock.advance(MUTEX_CHECK_RETRY_MS + 1000)
    await settle()
    expect(injected.filter((i) => i.key.startsWith('mutex-still-busy')).map((i) => i.to)).toEqual(['a-w1'])
    expect(holderText()).toBeUndefined()
  })

  it('连续失败：不授予，只通知用户一次', async () => {
    check = async () => ({ status: 'failed', detail: '退出码 127' })
    await begin(a, '甲', 'w1')
    await acquire(a, 'TK-1', 'w1')
    a.status.set('a-w1', 'idle')
    for (let i = 2; i <= 5; i++) {
      await settle()
      clock.advance(MUTEX_CHECK_RETRY_MS + 1000)
      await until(() => checks === i)
    }
    await settle()
    expect(alerts.filter((x) => x.label === '占用检查连续失败')).toHaveLength(1)
    expect(holderText()).toBeUndefined()
  })

  it('检查期间不占住锁文件；期间任务离开执行中则不授予', async () => {
    let finish: (r: MutexCheckResult) => void = () => undefined
    check = () => new Promise((r) => (finish = r))
    await begin(a, '甲', 'w1')
    const p = acquire(a, 'TK-1', 'w1')
    const failed = expect(p).rejects.toThrow('执行中')
    await until(() => checks === 1)
    await ops.mutex.createDef({ name: '另一个' }) // 能写锁文件
    await a.board.updateTask('TK-1', 'a-w1', { status: 'review' })
    finish({ status: 'idle' })
    await failed
    expect(holderText()).toBeUndefined()
  })
})

describe('提醒与本机独占', () => {
  it('占用 2 小时提醒 worker，再过 1 小时通知用户，各一次', async () => {
    await begin(a, '甲', 'w1')
    await acquire(a, 'TK-1', 'w1')
    const reminders = (): number => injected.filter((i) => i.key.startsWith('mutex-remind')).length
    clock.advance(119 * 60_000)
    await settle()
    expect(reminders()).toBe(0)
    clock.advance(61_000)
    await until(() => reminders() === 1)
    expect(alerts).toEqual([])
    clock.advance(60 * 60_000)
    await until(() => alerts.length === 1)
    clock.advance(5 * 60 * 60_000)
    await settle()
    expect(reminders()).toBe(1)
    expect(alerts).toHaveLength(1)
    expect(alerts[0].detail).toContain('强制释放')
  })

  it('整机被独占：使用者让出并释放，恢复共享后排回最前', async () => {
    await heldAndQueued()
    await a.board.updateTask('TK-1', 'flagship', { status: 'blocked', waitFor: { reason: '资源让出：本机计算资源被 b TK-9 独占' } })
    b.status.set('b-w1', 'offline')
    await settle()
    expect(queueText()).toEqual(['a TK-1', 'b TK-1'])
    expect(holderText()).toBeUndefined()
    b.status.set('b-w1', 'idle')
    a.status.set('a-w1', 'idle')
    await a.board.updateTask('TK-1', 'flagship', { status: 'todo', note: '恢复共享' })
    await until(() => holderText() === 'a TK-1')
    expect((await get(a, 'TK-1')).assignee).toBe('a-w1')
  })

  it('走完整的独占流程：批准 → 让出并释放栈 → 独占任务执行 → 恢复共享后重新取得', async () => {
    await begin(a, '甲', 'w1')
    await acquire(a, 'TK-1', 'w1')
    b.status.set('b-w1', 'offline')
    await mk(b, '性能测量')
    const hm = (ms: number): string => new Date(ms).toTimeString().slice(0, 5)
    await ops.service.updateDef('local:compute', { exclusiveWindows: [{ start: hm(clock.now() - 3_600_000), end: hm(clock.now() + 4 * 3_600_000) }] })
    const [r] = await ops.requestFor(b.ctx, ['TK-1'], '测性能')
    await ops.service.decide(r.batch, 'approve')
    await until(() => holderText() === undefined && queueText().length === 1)
    expect((await get(a, 'TK-1')).status).toBe('blocked')
    expect(injected.some((i) => i.to === 'a-w1' && i.key.startsWith('resource-yield') && i.text.includes('先关掉正在使用的互斥资源'))).toBe(true)
    a.status.set('a-w1', 'idle')
    b.status.set('b-w1', 'idle')
    await ops.service.tick()
    await until(async () => (await get(b, 'TK-1')).status === 'in_progress')
    expect(holderText()).toBeUndefined() // 独占期间不授予
    await b.board.claimTask('TK-1', 'b-w1', 'task/1')
    await b.board.updateTask('TK-1', 'b-w1', { status: 'done' })
    await ops.onTaskEvent(b.ctx, 'TK-1')
    await until(() => holderText() === 'a TK-1')
    expect((await get(a, 'TK-1')).assignee).toBe('a-w1')
  })

  it('独占授锁时，挂起中（可独占期结束）的任务还要互斥资源：排到队首，进展写明还在等', async () => {
    // b 的 TK-1 已在排队（worker 离线，不会被派走）；a 的 TK-1 因可独占期结束挂起、还声明了互斥资源
    b.status.set('b-w1', 'offline')
    await mk(b, '乙', { resources: [{ resource: 'MX-1', mode: 'shared' }] })
    await settle()
    expect(queueText()).toEqual(['b TK-1'])
    for (const k of a.status.keys()) a.status.set(k, 'offline')
    await mk(a, '甲', { resources: [{ resource: 'MX-1', mode: 'shared' }] })
    await a.board.updateTask('TK-1', 'flagship', { status: 'blocked', waitFor: { reason: `${WINDOW_END_REASON}：等下一个可独占期继续` } })
    await settle()
    expect(queueText()).toEqual(['b TK-1']) // 挂起的任务不排队

    const hm = (ms: number): string => new Date(ms).toTimeString().slice(0, 5)
    await ops.service.updateDef('local:compute', { exclusiveWindows: [{ start: hm(clock.now() - 3_600_000), end: hm(clock.now() + 4 * 3_600_000) }] })
    const [r] = await ops.requestFor(a.ctx, ['TK-1'], '测性能')
    await ops.service.decide(r.batch, 'approve')
    await until(() => ops.service.stateOf().phase === 'exclusive')

    const t = await get(a, 'TK-1')
    expect(t.status).toBe('todo')
    expect(t.body).toContain('还在等 本地栈，拿到后派单')
    expect(queueText()).toEqual(['a TK-1', 'b TK-1']) // 排在已排队的 b 前面
  })

  it('没有互斥资源时派单照常，不写互斥数据', async () => {
    await ops.mutex.removeDef('MX-1')
    await mk(a, '普通任务')
    await settle()
    expect((await get(a, 'TK-1')).status).toBe('in_progress')
    expect(ops.snapshot().mutexes).toEqual([])
  })
})

describe('设置页的试运行', () => {
  it('返回检查结果，不记录 lastCheck、不影响占用与队列', async () => {
    check = async (c) => ({ status: 'busy', detail: c })
    const before = JSON.stringify(ops.service.snapshot())
    expect(await ops.mutex.testCheck('echo demo')).toEqual({ status: 'busy', detail: 'echo demo' })
    expect(JSON.stringify(ops.service.snapshot())).toBe(before)
    check = async () => {
      throw new Error('起不来')
    }
    expect(await ops.mutex.testCheck('x')).toEqual({ status: 'failed', detail: '起不来' })
  })
})
