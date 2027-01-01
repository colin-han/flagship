import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ResourceOps, type ResourceOpsHost } from '../../../src/main/controller/resourceOps'
import { TaskCycleService, type TaskCycleServiceHost } from '../../../src/main/controller/taskCycle'
import type { ProjectContext } from '../../../src/main/controller/types'
import { whenLocksIdle } from '../../../src/main/store/atomicFile'
import { SleepLedger } from '../../../src/main/proc/awakeClock'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { ConditionCheckResult, ConditionView } from '../../../src/shared/conditionResources'
import type { SessionStatus, Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'

/**
 * 条件资源（D-136，docs/requirements/condition-resources.md §7）：走真实的 BoardStore、锁文件与派单循环，
 * 只替换会话、时钟与检查脚本。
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
let result: ConditionCheckResult
let scripts: string[]
let notified: string[]
let ops: ResourceOps
let cycle: TaskCycleService
let sleeps: SleepLedger
let opened: ResourceOps[]

function makeProject(slug: string, workers: string[]): Proj {
  const pdir = join(dir, 'data', 'projects', slug)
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
let mutexCheckFn: (command: string) => Promise<{ status: 'idle' | 'busy' }> = async () => ({ status: 'idle' })

async function boot(): Promise<void> {
  sleeps = new SleepLedger(clock.now)
  const host = {
    contexts,
    sleeps,
    baseEnv: {},
    deps: {
      paths: { dataDir: join(dir, 'data'), projectDir: (slug: string) => join(dir, 'data', 'projects', slug) },
      settings: {},
      now: clock.now,
      resourceClock: { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      host: { broadcast: () => undefined },
      mutexCheck: (c: string) => mutexCheckFn(c),
      conditionCheck: async (script: string) => {
        scripts.push(script)
        return result
      }
    },
    deliver: (ctx: ProjectContext, to: string, key: string, text: string) => void injected.push({ slug: ctx.cfg.slug, to, key, text }),
    notifyAssigned: (ctx: ProjectContext, id: string, to: string) => void injected.push({ slug: ctx.cfg.slug, to, key: `assigned:${id}`, text: id }),
    reportWatchdog: (r: (typeof alerts)[number]) => void alerts.push(r),
    terminals: { writeOrQueue: () => undefined },
    notifier: { notify: (_p: string, n: { title: string }) => void notified.push(n.title) },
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

const view = (): ConditionView => ops.snapshot().conditions?.[0] as ConditionView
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
/** 等派单检查把后续影响都处理完 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 2; i++) {
    await idle()
    await cycle.checkDispatch()
    await idle()
  }
}
let a: Proj
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'condition-'))
  clock = manualClock(Date.now() - 10 * 60_000)
  projects = new Map()
  contexts = new Map()
  injected = []
  alerts = []
  notified = []
  result = { ok: true }
  scripts = []
  opened = []
  a = makeProject('a', ['w1', 'w2'])
  await boot()
})
afterEach(async () => {
  for (const o of opened) o.dispose()
  await idle()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

const vpn = (): ReturnType<ResourceOps['condition']['create']> => ops.condition.create({ name: 'VPN', script: 'true' })
const offline = (): void => a.status.forEach((_, k) => a.status.set(k, 'offline'))
const needs = { resources: [{ resource: 'CD-1', mode: 'shared' as const }] }
/** 过一个检查周期，并把结果引发的派单检查处理完 */
const tick = async (): Promise<void> => {
  clock.advance(61_000)
  await settle()
}
const status = async (id = 'TK-1'): Promise<string> => (await get(a, id)).status

const shown = (): { script: string; name: string; intervalSec: number } => {
  const p = view().pending as { script: string; name: string; intervalSec: number }
  return { script: p.script, name: p.name, intervalSec: p.intervalSec }
}

describe('和其他资源一起等', () => {
  const both = { resources: ['CD-1', 'MX-1'] }

  it('只要有一个还没满足就不恢复：条件先恢复、又断开，拿到互斥资源也不恢复；两个都满足才派单', async () => {
    await ops.mutex.createDef({ name: '本地栈' })
    await vpn()
    await begin(a, '占用者', 'w1')
    await ops.mutex.acquire(a.ctx, 'a-w1', 'TK-1', 'MX-1')
    await begin(a, '甲', 'w2')
    await ops.mutex.acquire(a.ctx, 'a-w2', 'TK-2', 'MX-1')
    await a.board.updateTask('TK-2', 'architect', { waitFor: both })
    a.status.set('a-w2', 'idle')
    await tick()
    await tick()
    expect((await get(a, 'TK-2')).blockedOn?.resources).toEqual(['CD-1', 'MX-1'])
    expect((await get(a, 'TK-2')).body).toContain('VPN已可用；仍在等 MX-1')

    result = { ok: false }
    await tick()
    await tick()
    await ops.mutex.release(a.ctx, 'a-w1', 'TK-1', 'MX-1')
    await settle()
    expect(await status('TK-2')).toBe('blocked')

    result = { ok: true }
    await tick()
    await tick()
    expect(await status('TK-2')).toBe('in_progress')
  })

  it('同时等独占申请：条件不可用时不授锁、授了锁也要等条件；条件恢复后锁已到手才解除', async () => {
    await vpn()
    offline()
    await mk(a, '测量', needs)
    await settle()
    const t = await get(a, 'TK-1')
    result = { ok: false }
    await tick()
    await tick()
    await a.board.updateTask('TK-1', 'architect', { waitFor: { resources: ['CD-1', 'XR-1'] } })
    await ops.requestFor(a.ctx, [t.id], '性能测量')
    await ops.service.updateDef('local:compute', { availability: 'always' })
    await ops.service.decide('XR-1', 'approve')
    await settle()
    expect(await status()).toBe('blocked')

    result = { ok: true }
    await tick()
    await tick()
    await settle()
    expect(['todo', 'in_progress']).toContain(await status())
    expect(ops.snapshot().states[0]).toMatchObject({ phase: 'exclusive', request: 'XR-1' })
  })
})

describe('同时等互斥资源和本机独占（TK-592）', () => {
  let mutexCheck: 'idle' | 'busy'
  /** 申请 MX-1 + 独占：task 挂起等两样；holder=true 时先让别的任务占着 MX-1 */
  const setup = async (opts: { holder?: boolean; check?: boolean; cd?: boolean; xr?: string[] } = {}): Promise<void> => {
    mutexCheck = 'idle'
    await ops.mutex.createDef({ name: '本地栈', ...(opts.check ? { checkCommand: 'check' } : {}) })
    if (opts.cd) await vpn()
    offline()
    await mk(a, '测量')
    if (opts.holder) {
      await begin(a, '占用者', 'w1')
      await ops.mutex.acquire(a.ctx, 'a-w1', 'TK-2', 'MX-1')
      offline()
    }
    await ops.requestFor(a.ctx, ['TK-1'], '性能测量')
    await a.board.updateTask('TK-1', 'architect', { status: 'blocked', waitFor: { resources: [...(opts.cd ? ['CD-1'] : []), 'MX-1', ...(opts.xr ?? ['XR-1'])] } })
    await settle()
  }
  const approve = async (): Promise<void> => {
    await ops.service.updateDef('local:compute', { availability: 'always' })
    await ops.service.decide('XR-1', 'approve')
    await settle()
    await tick()
  }
  const lock = (): unknown => ops.snapshot().states[0]
  const holders = (): string[] => ops.service.mutexLocks().holders.map((h) => h.task)
  /** 让一个空闲 worker 出现 */
  const online = async (): Promise<void> => {
    a.status.set('a-w2', 'idle')
    await tick()
    await tick()
  }
  const dispatched = async (): Promise<void> => {
    expect(await status()).toBe('in_progress')
    expect(holders()).toEqual(['TK-1'])
    expect(lock()).toMatchObject({ phase: 'exclusive', request: 'XR-1' })
  }

  beforeEach(() => {
    mutexCheck = 'idle'
    mutexCheckFn = async () => ({ status: mutexCheck })
  })

  it('两个资源都空闲：授锁并拿到互斥资源后派出', async () => {
    await setup()
    await approve()
    await online()
    await dispatched()
  })

  it('互斥资源被占用：不授锁；释放后授锁并派出', async () => {
    await setup({ holder: true })
    await approve()
    await online()
    expect(await status()).toBe('blocked')
    expect(lock()).toMatchObject({ phase: 'shared' })

    a.status.set('a-w1', 'idle')
    await ops.mutex.release(a.ctx, 'a-w1', 'TK-2', 'MX-1')
    await a.board.updateTask('TK-2', 'architect', { status: 'cancelled' })
    await settle()
    await tick()
    await dispatched()
  })

  it('另有条件资源不可用：恢复后才授锁并派出', async () => {
    await setup({ cd: true })
    result = { ok: false }
    await tick()
    await tick()
    await approve()
    await online()
    expect(await status()).toBe('blocked')
    expect(holders()).toEqual([])

    result = { ok: true }
    await tick()
    await tick()
    await tick()
    await dispatched()
  })

  it('同时等两个 XR，其中一个已撤回：仍能恢复', async () => {
    await setup({ xr: ['XR-7', 'XR-1'] })
    await approve()
    await online()
    await dispatched()
  })

  it('授锁后占用检查变为占用：不长期占着整机独占，撤回到队列；空闲后重新授锁并派出', async () => {
    await setup({ check: true })
    await approve()
    await tick()
    expect(lock()).toMatchObject({ phase: 'exclusive' })
    mutexCheck = 'busy'
    await online()
    expect(await status()).not.toBe('in_progress')
    expect(holders()).toEqual([])
    expect(lock()).toMatchObject({ phase: 'shared' })

    mutexCheck = 'idle'
    await tick()
    await tick()
    await tick()
    await dispatched()
  })
})

describe('上次检查时间', () => {
  it('停止检查、重启后仍保留；没有任务依赖时手动检查的时间也保留', async () => {
    await vpn()
    offline()
    await mk(a, '要 VPN', needs)
    await settle()
    await tick()
    const last = view().checkedAt
    await a.board.updateTask('TK-1', 'architect', { status: 'cancelled' })
    await settle()
    expect(view()).toMatchObject({ checking: false, checkedAt: last })

    clock.advance(300_000)
    await ops.condition.checkNow('CD-1')
    await settle()
    const manual = new Date(clock.now()).toISOString()
    expect(view().checkedAt).toBe(manual)

    await boot()
    expect(view().checkedAt).toBe(manual)
  })
})

describe('删除', () => {
  it('没打开的项目里有任务依赖它时也不能删除', async () => {
    offline()
    await vpn()
    await mk(a, '要 VPN', needs)
    await settle()
    writeFileSync(join(dir, 'data', 'projects', 'a', 'project.json'), JSON.stringify(a.ctx.cfg))
    contexts.delete('a')
    await expect(ops.condition.remove('CD-1')).rejects.toThrow('TK-1')
  })
})

describe('检查与挂起', () => {
  it('没有未完成的任务依赖时不运行脚本', async () => {
    await vpn()
    await mk(a, '无关')
    await settle()
    await tick()
    expect(scripts).toEqual([])
  })

  it('不可用时待派单任务自动挂起，恢复后回到待派单并派出；单次抖动不改变状态', async () => {
    result = { ok: false, detail: '连不上' }
    await vpn()
    await mk(a, '要 VPN', needs)
    await settle()
    expect((await get(a, 'TK-1')).blockedOn?.resources).toEqual(['CD-1'])
    expect(view()).toMatchObject({ status: 'unavailable', detail: '连不上', waiting: [{ project: 'a', task: 'TK-1' }] })

    result = { ok: true }
    await tick()
    expect(view().status).toBe('unavailable')
    expect(await status()).toBe('blocked')
    await tick()
    expect(view().status).toBe('available')
    expect(await status()).toBe('in_progress')
  })

  it('正在执行的任务不受影响', async () => {
    await vpn()
    await begin(a, '甲', 'w1', needs)
    result = { ok: false }
    await tick()
    await tick()
    expect(view().status).toBe('unavailable')
    expect(await status()).toBe('in_progress')
  })

  it('worker 中途挂起等待：要等挂起之后的一次成功检查，再自动恢复', async () => {
    await vpn()
    await begin(a, '甲', 'w1')
    offline()
    result = { ok: false }
    await a.board.updateTask('TK-1', 'a-w1', { status: 'blocked', waitFor: { resources: ['CD-1'] }, note: '连不上' })
    await settle()
    expect(await status()).toBe('blocked')
    result = { ok: true }
    await tick()
    await tick()
    expect(await status()).toBe('todo')
  })

  it('脚本无法执行：按不可用处理，连续 3 次通知用户', async () => {
    result = { ok: false, failed: true, detail: '无法执行' }
    await vpn()
    await mk(a, '要 VPN', needs)
    await settle()
    expect(await status()).toBe('blocked')
    await tick()
    expect(alerts).toEqual([])
    await tick()
    await tick()
    expect(alerts.map((x) => x.label)).toEqual(['条件检查脚本无法执行'])
  })

  it('同时等前置任务、设了暂停时间：不提前执行，记录写明还在等什么', async () => {
    offline()
    result = { ok: false }
    await vpn()
    await mk(a, '前置')
    await mk(a, '要 VPN', { ...needs, dependsOn: ['TK-1'] })
    await settle()
    result = { ok: true }
    await a.board.updateTask('TK-2', 'architect', { waitFor: { resources: ['CD-1'] } })
    await tick()
    await tick()
    expect(await status('TK-2')).toBe('blocked')
    expect((await get(a, 'TK-2')).body).toContain('VPN已可用；仍在等 TK-1')

    await a.board.updateTask('TK-1', 'architect', { status: 'cancelled' })
    await a.board.updateTask('TK-2', 'architect', { dependsOn: [] })
    await settle()
    expect(await status('TK-2')).toBe('todo')
  })

  it('设了暂停时间的任务恢复后仍要等，记录写明', async () => {
    result = { ok: false }
    await vpn()
    offline()
    await mk(a, '要 VPN', needs)
    await settle()
    const doc = await get(a, 'TK-1')
    await a.board.putTask({ ...doc, notBefore: new Date(Date.now() + 3600_000).toISOString() })
    result = { ok: true }
    await tick()
    await tick()
    expect(await status()).toBe('todo')
    expect((await get(a, 'TK-1')).body).toContain('仍暂停到')
  })

  it('app 重启、唤醒后先检查再派单', async () => {
    await vpn()
    offline()
    await mk(a, '要 VPN', needs)
    await settle()
    expect(view().status).toBe('available')

    result = { ok: false }
    await boot()
    await settle()
    expect(await status()).toBe('blocked')

    result = { ok: true }
    ops.condition.invalidate()
    await settle()
    expect(await status()).toBe('todo')
    expect(view().status).toBe('available')
  })
})

describe('脚本批准', () => {
  it('批准时名称或间隔和看到的不一样也拒绝', async () => {
    await ops.condition.submit('a', { name: 'VPN', script: 'v1' })
    const seen = shown()
    await ops.condition.submit('a', { id: 'CD-1', name: 'VPN', script: 'v1', intervalSec: 3600 })
    await expect(ops.condition.approve('CD-1', seen)).rejects.toThrow('又改过')
  })

  it('提交后批准前不运行；批准只对看到的那份内容有效；修改待批准时继续用旧脚本', async () => {
    offline()
    await ops.condition.submit('a', { name: 'VPN', script: 'v1' })
    await mk(a, '要 VPN', needs)
    await settle()
    expect(scripts).toEqual([])
    expect(ops.condition.gate(await get(a, 'TK-1'))).toBe('等用户批准「VPN」的检查脚本')
    expect(notified).toHaveLength(1)

    await expect(ops.condition.approve('CD-1', { ...shown(), script: 'v0' })).rejects.toThrow('又改过')
    await ops.condition.approve('CD-1', shown())
    await settle()
    expect(scripts).toEqual(['v1'])

    await ops.condition.submit('a', { id: 'CD-1', name: 'VPN', script: 'v2' })
    await tick()
    expect(scripts.at(-1)).toBe('v1')
    await ops.condition.approve('CD-1', shown())
    await settle()
    expect(scripts.at(-1)).toBe('v2')
  })

  it('有未完成的任务依赖时不能删除', async () => {
    offline()
    await vpn()
    await mk(a, '要 VPN', needs)
    await expect(ops.condition.remove('CD-1')).rejects.toThrow('TK-1')
  })
})

describe('什么任务需要它（TK-597）', () => {
  it('只改说明：不重新检查、状态和脚本不变；换行与控制字符被清掉', async () => {
    offline()
    await vpn()
    await mk(a, '要 VPN', needs)
    await settle()
    const before = { runs: scripts.length, status: view().status }

    await ops.condition.update('CD-1', { name: 'VPN', script: 'true', intervalSec: 60, usage: '  拉取代码\n访问\u0007内部服务  ' })
    await settle()

    expect(view().usage).toBe('拉取代码 访问 内部服务')
    expect(view().script).toBe('true')
    expect({ runs: scripts.length, status: view().status }).toEqual(before)
  })

  it('超过 300 字拒绝；改成空串表示清掉', async () => {
    await vpn()
    await expect(ops.condition.update('CD-1', { usage: '长'.repeat(301) })).rejects.toThrow('最多 300')
    await ops.condition.update('CD-1', { usage: '推送代码' })
    await ops.condition.update('CD-1', { usage: '' })
    expect(view().usage).toBeUndefined()
  })

  it('Architect 只改说明时不用传脚本，不进待批准，也不通知用户', async () => {
    await vpn()
    await ops.condition.submit('a', { id: 'CD-1', usage: '推送代码' })

    expect(view().usage).toBe('推送代码')
    expect(view().pending).toBeUndefined()
    expect(view().script).toBe('true')
    expect(notified).toEqual([])
  })

  it('待批准的新资源可以补写说明，原来的提交内容不变，批准后说明还在', async () => {
    await ops.condition.submit('a', { name: 'VPN', script: 'v1' })
    const pending = view().pending
    await ops.condition.submit('a', { id: 'CD-1', usage: '推送代码' })

    expect(view().pending).toEqual(pending)
    await ops.condition.approve('CD-1', shown())
    expect(view().usage).toBe('推送代码')
    expect(view().script).toBe('v1')
  })

  it('提交新资源或脚本修改时一并写说明，说明立即生效', async () => {
    await ops.condition.submit('a', { name: 'VPN', script: 'v1', usage: '推送代码' })
    expect(view().usage).toBe('推送代码')
    await ops.condition.approve('CD-1', shown())
    await ops.condition.submit('a', { id: 'CD-1', name: 'VPN', script: 'v2', usage: '拉取代码' })
    expect(view().usage).toBe('拉取代码')
    expect(view().script).toBe('v1')
  })

  it('不传脚本时不能改名称、间隔，也不能新建', async () => {
    await vpn()
    await expect(ops.condition.submit('a', { id: 'CD-1', name: '别的名字', usage: 'x' })).rejects.toThrow('脚本')
    await expect(ops.condition.submit('a', { id: 'CD-1', intervalSec: 120, usage: 'x' })).rejects.toThrow('脚本')
    await expect(ops.condition.submit('a', { id: 'CD-1' })).rejects.toThrow('脚本')
    await expect(ops.condition.submit('a', { name: '另一个', usage: 'x' })).rejects.toThrow('脚本')
  })

  it('旧数据没有说明字段：照常读取', async () => {
    await vpn()
    await boot()
    expect(view().name).toBe('VPN')
    expect(view().usage).toBeUndefined()
  })
})
