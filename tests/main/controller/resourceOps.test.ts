import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CLEAR_INPUT, INTERRUPT_CLEAR_DELAY_MS, ResourceOps, reviewerYieldMessage, taskSkippedMessage, windowEndMessage, yieldNoticeMessage, type ResourceOpsHost } from '../../../src/main/controller/resourceOps'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { whenLocksIdle } from '../../../src/main/store/atomicFile'
import { planDispatch } from '../../../src/shared/dispatchRules'
import { DEFAULT_LOCAL_COMPUTE, isYieldReason, WINDOW_END_REASON, type ExclusiveRequest, type ResourcePendingCard } from '../../../src/shared/resources'
import type { SessionStatus, Task } from '../../../src/shared/types'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { waitFor } from '../../helpers/waitFor'

/**
 * 资源与独占锁的控制器接线（TK-492，resources.md §10）：两个项目共用一份锁，
 * 申请 → 确认卡 → 批准 → 让出（挂起 + 通知 + 宽限后中断）→ 独占（派单门槛）→ 到期提醒 → 到期挂起 → 释放后自动恢复。
 */

/** 本地时间 2026-12-10 的某个时刻（dayOffset 天后） */
const t = (h: number, m = 0, dayOffset = 0): number => new Date(2026, 11, 10 + dayOffset, h, m, 0, 0).getTime()

interface Proj {
  slug: string
  board: BoardStore
  events: EventLog
  runtimes: Map<string, SessionStatus>
  mergeTicks: number
  /** 全量测试：正在跑，与收到的让出 / 继续 */
  fullTest: { working: boolean; calls: string[] }
  /** app 自动合并：正在做的事，与收到的让出 / 继续 */
  appMerge: { active: boolean; calls: string[] }
  appMergeOn: boolean
  deferred: { id: string; reason: string; detail?: string }[]
}

let dir: string
let clock: ManualClock
let projects: Map<string, Proj>
let injected: { slug: string; to: string; key: string; text: string }[]
let writes: { name: string; text: string }[]
let alerts: { slug: string; session: string; label: string; detail: string }[]
let pushes: { channel: string; payload: unknown }[]
let notices: { slug: string; title: string }[]
let dispatchChecks: number
let opsList: ResourceOps[]

async function makeProject(slug: string): Promise<Proj> {
  const pdir = join(dir, slug)
  const events = new EventLog(pdir)
  const board = new BoardStore(pdir, events)
  const p: Proj = { slug, board, events, runtimes: new Map(), mergeTicks: 0, fullTest: { working: false, calls: [] }, deferred: [], appMerge: { active: false, calls: [] }, appMergeOn: false }
  projects.set(slug, p)
  return p
}

function makeOps(): ResourceOps {
  const contexts = new Map(
    [...projects.values()].map((p) => [
      p.slug,
      {
        activated: true,
        cfg: {
          slug: p.slug,
          name: `项目${p.slug}`,
          get appMerge() {
            return p.appMergeOn
          }
        },
        board: p.board,
        events: p.events,
        sessionNames: { architect: `${p.slug}-architect`, reviewer: `${p.slug}-reviewer` },
        sessions: { list: () => [...p.runtimes].map(([name, status]) => ({ name, status })) },
        appMerge: {
          get active() {
            return p.appMerge.active ? {} : undefined
          },
          yieldResource: () => void p.appMerge.calls.push('立即停'),
          kick: () => void p.appMerge.calls.push('继续')
        },
        mergeDefer: { tick: async () => void (p.mergeTicks += 1), defer: (id: string, reason: string, detail?: string) => void p.deferred.push({ id, reason, ...(detail ? { detail } : {}) }) },
        checkSetup: { working: false, yieldResource: () => undefined, tick: async () => undefined },
        fullTest: {
          get working() {
            return p.fullTest.working
          },
          yieldResource: () => void p.fullTest.calls.push('让出'),
          tick: async () => void p.fullTest.calls.push('继续')
        }
      }
    ])
  )
  const host = {
    contexts,
    deps: {
      paths: { dataDir: join(dir, 'data') },
      now: clock.now,
      resourceClock: { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      host: { broadcast: (channel: string, payload: unknown) => void pushes.push({ channel, payload }) }
    },
    deliver: (ctx: { cfg: { slug: string } }, to: string, key: string, text: string) => void injected.push({ slug: ctx.cfg.slug, to, key, text }),
    reportWatchdog: (r: { slug: string; session: string; label: string; detail: string }) => void alerts.push(r),
    terminals: { writeOrQueue: (name: string, text: string) => void writes.push({ name, text }) },
    notifier: { notify: (slug: string, c: { title: string }) => void notices.push({ slug, title: c.title }) },
    checkDispatch: async () => void (dispatchChecks += 1)
  } as unknown as ResourceOpsHost
  const ops = new ResourceOps(host)
  opsList.push(ops)
  return ops
}

/** 让任务进入执行中（派给 worker 并确认） */
async function run(p: Proj, id: string, worker: string): Promise<void> {
  await p.board.dispatchTask(id, worker)
  await p.board.claimTask(id, worker, `task/${id}`)
}

const mk = (p: Proj, title: string): Promise<Task> => p.board.createTask({ title, body: 'b', priority: 'P1', createdBy: 'pm' })

/** 推进时钟并等状态机跑完这次推进触发的副作用 */
async function advanceTo(ops: ResourceOps, ms: number): Promise<void> {
  clock.advance(ms - clock.now())
  await ops.service.tick()
}

/** 用 app 的派单规则看任务是否可派（只看等待原因） */
async function waitReason(ops: ResourceOps, p: Proj, id: string): Promise<string | undefined> {
  const tasks = await p.board.listTasks()
  const plan = planDispatch({ now: clock.now(), tasks, phases: [], workers: [], resourceGate: (x) => ops.service.gate(p.slug, x) })
  const why = plan.waits[id]
  return why === '没有可用的 worker' ? undefined : why // 测试里不放 worker：只关心规则与锁条件
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-resource-ops-'))
  clock = manualClock(t(12))
  projects = new Map()
  injected = []
  writes = []
  alerts = []
  pushes = []
  notices = []
  dispatchChecks = 0
  opsList = []
})

afterEach(async () => {
  for (const o of opsList) o.dispose()
  await whenLocksIdle()
  await rm(dir, { recursive: true, force: true })
})

describe('资源锁接线（TK-492）', () => {
  it('§10-1 没有声明资源的任务：共享状态下派单不受影响', async () => {
    const b = await makeProject('b')
    const ops = makeOps()
    await ops.start()
    await mk(b, '普通任务')
    expect(await waitReason(ops, b, 'TK-1')).toBeUndefined()
  })

  it('§10-2 申请弹确认卡（推送 + 系统通知，带受影响的项目与执行中任务数）；拒绝 → rejected，任务不派', async () => {
    const a = await makeProject('a')
    const b = await makeProject('b')
    await mk(a, '性能测量')
    await mk(b, '别的活')
    await run(b, 'TK-1', 'b-w1')
    const ops = makeOps()
    await ops.start()
    const created = await ops.requestFor({ cfg: { slug: 'a' }, board: a.board } as never, ['TK-1'], '性能测量要排除其他负载')
    expect(created.map((x) => x.status)).toEqual(['pending'])
    expect((await a.board.getTask('TK-1')).resources).toEqual([{ resource: 'local:compute', mode: 'exclusive' }])
    const card = await waitFor(() => {
      const c = pushes.find((x) => x.channel.endsWith('resourcePending'))?.payload as ResourcePendingCard | undefined
      if (!c) throw new Error('确认卡还没推送')
      return c
    })
    expect(card.requests.map((x) => x.task)).toEqual(['TK-1'])
    expect(card.impact).toEqual(expect.arrayContaining([{ project: 'b', running: 1 }]))
    expect(notices).toEqual([{ slug: 'a', title: '项目a：申请独占本机计算资源' }])
    expect(await waitReason(ops, a, 'TK-1')).toContain('待用户批准')
    expect(await ops.pendingCards()).toHaveLength(1)
    await ops.service.decide(created[0].batch, 'reject')
    expect(ops.snapshot().requests[0].status).toBe('rejected')
    expect(await waitReason(ops, a, 'TK-1')).toBe('独占申请未提交')
    expect(await ops.pendingCards()).toHaveLength(0)
  })

  it('§10-3/4/5/7 两个项目：让出挂起 + 通知 → 宽限后中断仍在运行的会话 → 授权 → B 派单暂停 → 到期提醒 → 到期挂起 → 释放后自动恢复', async () => {
    const a = await makeProject('a')
    const b = await makeProject('b')
    await mk(a, '性能测量')
    await mk(b, '执行中的共享任务')
    await mk(b, '待派的共享任务')
    await run(b, 'TK-1', 'b-w1')
    b.runtimes.set('b-w1', 'busy')
    const ops = makeOps()
    await ops.start()
    const [req] = await ops.requestFor({ cfg: { slug: 'a' }, board: a.board } as never, ['TK-1'], '性能测量')
    await ops.service.decide(req.batch, 'approve')
    expect(await waitReason(ops, a, 'TK-1')).toContain('排队中')
    expect(await waitReason(ops, b, 'TK-2')).toBeUndefined() // 还没到可独占期

    // 20:00 进入可独占期：让出中，B 的执行中任务挂起并收到「在安全点停下」
    await advanceTo(ops, t(20))
    expect(ops.service.stateOf().phase).toBe('yielding')
    const b1 = await b.board.getTask('TK-1')
    expect(b1.status).toBe('blocked')
    expect(isYieldReason(b1.blockedOn?.reason)).toBe(true)
    expect(b1.blockedOn?.reason).toContain('a TK-1')
    const notice = injected.find((x) => x.slug === 'b' && x.to === 'b-w1')
    expect(notice?.text).toContain('请在安全点停下')
    expect(notice?.text).toContain('停掉你自己启动的进程')
    expect(await waitReason(ops, b, 'TK-2')).toContain('资源让出中')

    // 会话一直在跑：宽限 15 分钟到 → 中断当前一轮（写 Esc，不结束进程），记时间线 + 任务进展 + 告警，再授权
    await advanceTo(ops, t(20, 10))
    expect(writes).toEqual([])
    expect(ops.service.stateOf().phase).toBe('yielding')
    await advanceTo(ops, t(20, 15))
    expect(writes).toEqual([{ name: 'b-w1', text: '\x1b' }])
    expect((await b.events.list()).some((e) => e.kind === 'session_interrupted' && e.ref === 'b-w1')).toBe(true)
    expect(alerts.map((x) => x.label)).toEqual(['已中断会话当前一轮'])
    expect((await b.board.getTask('TK-1')).body).toContain('中断了 b-w1 的当前一轮')
    expect(ops.service.stateOf().phase).toBe('exclusive')
    // 1.5 秒后清空输入框（Esc 可能把原提示词放回输入框，不清会和下一条注入拼在一起）
    clock.advance(INTERRUPT_CLEAR_DELAY_MS)
    expect(writes).toEqual([
      { name: 'b-w1', text: '\x1b' },
      { name: 'b-w1', text: CLEAR_INPUT }
    ])

    // 独占中：A 的持锁任务可派，B 的共享任务（§10-7 另一个项目）暂停
    expect(await waitReason(ops, a, 'TK-1')).toBeUndefined()
    expect(await waitReason(ops, b, 'TK-2')).toContain('资源被独占至 08:00')
    await run(a, 'TK-1', 'a-w1')
    a.runtimes.set('a-w1', 'busy')

    // 07:30 到期前提醒持有者
    await advanceTo(ops, t(7, 30, 1))
    expect(injected.find((x) => x.slug === 'a' && x.to === 'a-w1' && x.key.startsWith('resource-expiry'))?.text).toContain('08:00 结束')

    // 08:00 到期：未完成的独占任务挂起、申请回队列（suspended），中断仍在运行的持有者；随即释放
    const ticksBefore = dispatchChecks
    await advanceTo(ops, t(8, 0, 1))
    const a1 = await a.board.getTask('TK-1')
    expect(a1.status).toBe('blocked')
    expect(a1.blockedOn?.reason?.startsWith(WINDOW_END_REASON)).toBe(true)
    expect(ops.snapshot().requests[0].status).toBe('suspended')
    expect(writes.at(-1)).toEqual({ name: 'a-w1', text: '\x1b' })
    expect(ops.service.stateOf().phase).toBe('shared')

    // §10-5 释放后：让出挂起的任务回到 todo（优先派回原负责人），恢复暂缓的合并与全量测试，触发派单
    const b1After = await b.board.getTask('TK-1')
    expect(b1After.status).toBe('todo')
    expect(b1After.lastAssignee).toBe('b-w1')
    expect(b.mergeTicks).toBeGreaterThan(0)
    expect(b.fullTest.calls).toContain('继续')
    expect(dispatchChecks).toBeGreaterThan(ticksBefore)
    expect(await waitReason(ops, b, 'TK-2')).toBeUndefined()

    // 下一晚：挂起的独占申请再次排到队首；持锁后 A 的任务自动解除挂起
    b.runtimes.set('b-w1', 'idle')
    await advanceTo(ops, t(20, 0, 1))
    expect(ops.service.stateOf().phase).toBe('exclusive') // 没有共享持有者，立即授权
    expect((await a.board.getTask('TK-1')).status).toBe('todo')
  })

  it('共享持有者都停下（会话空闲）就立即授权，不等宽限、不中断', async () => {
    const a = await makeProject('a')
    const b = await makeProject('b')
    await mk(a, '性能测量')
    await mk(b, '执行中')
    await run(b, 'TK-1', 'b-w1')
    b.runtimes.set('b-w1', 'busy')
    const ops = makeOps()
    await ops.start()
    const [req] = await ops.requestFor({ cfg: { slug: 'a' }, board: a.board } as never, ['TK-1'], '性能测量')
    await ops.service.decide(req.batch, 'approve')
    await advanceTo(ops, t(20))
    expect(ops.service.stateOf().phase).toBe('yielding')
    b.runtimes.set('b-w1', 'idle') // worker 在安全点停下并结束本轮
    await advanceTo(ops, t(20, 2))
    expect(ops.service.stateOf().phase).toBe('exclusive')
    expect(writes).toEqual([])
  })

  it('reviewer 有待合并任务且正在运行：算共享持有者', async () => {
    const a = await makeProject('a')
    const b = await makeProject('b')
    await mk(a, '性能测量')
    await mk(b, '待合并')
    await run(b, 'TK-1', 'b-w1')
    await b.board.updateTask('TK-1', 'b-w1', { status: 'review' })
    b.runtimes.set('b-reviewer', 'busy')
    const ops = makeOps()
    await ops.start()
    const [req] = await ops.requestFor({ cfg: { slug: 'a' }, board: a.board } as never, ['TK-1'], '性能测量')
    await ops.service.decide(req.batch, 'approve')
    await advanceTo(ops, t(20))
    expect(ops.service.stateOf().phase).toBe('yielding')
    // 已交给 reviewer 的合并请求记为合并暂缓，reviewer 被告知做完手上这个就停
    expect(b.deferred).toEqual([{ id: 'TK-1', reason: 'resource', detail: '资源让出中（独占至 08:00）' }])
    expect(injected.find((x) => x.to === 'b-reviewer')?.text).toContain('不要再处理其他待合并任务')
    b.runtimes.set('b-reviewer', 'idle')
    await advanceTo(ops, t(20, 1))
    expect(ops.service.stateOf().phase).toBe('exclusive')
  })

  it('app 正在自动合并（TK-557）：算共享持有者；让出时马上停全量测试，宽限到了停合并，回到共享后继续', async () => {
    const a = await makeProject('a')
    const b = await makeProject('b')
    await mk(a, '性能测量')
    await mk(b, '待合并')
    await run(b, 'TK-1', 'b-w1')
    await b.board.updateTask('TK-1', 'b-w1', { status: 'review' })
    b.appMergeOn = true
    b.appMerge.active = true
    b.fullTest.working = true
    const ops = makeOps()
    await ops.start()
    const [req] = await ops.requestFor({ cfg: { slug: 'a' }, board: a.board } as never, ['TK-1'], '性能测量')
    await ops.service.decide(req.batch, 'approve')
    await advanceTo(ops, t(20))
    expect(ops.service.stateOf().phase).toBe('yielding')
    expect([b.appMerge.calls, b.fullTest.calls]).toEqual([[], ['让出']])
    expect(b.deferred).toEqual([]) // 不走 reviewer 的暂缓
    expect(injected.filter((x) => x.to === 'b-reviewer')).toEqual([])
    await advanceTo(ops, t(20, 16))
    expect(b.appMerge.calls).toEqual(['立即停'])
    b.appMerge.active = false
    await advanceTo(ops, t(20, 16, 30))
    expect(ops.service.stateOf().phase).toBe('yielding') // 全量测试还没停完
    b.fullTest.working = false
    await advanceTo(ops, t(20, 17))
    expect(ops.service.stateOf().phase).toBe('exclusive')
    await a.board.updateTask('TK-1', 'pm', { status: 'cancelled', note: '不做了' })
    await ops.onTaskEvent({ cfg: { slug: 'a' }, board: a.board } as never, 'TK-1')
    await advanceTo(ops, t(20, 18))
    expect(b.appMerge.calls.at(-1)).toBe('继续')
  })

  it('任务结束（合并 / 取消）或资源声明改回共享：结束或撤回它的申请', async () => {
    const a = await makeProject('a')
    await mk(a, '一')
    await mk(a, '二')
    const ops = makeOps()
    await ops.start()
    const ctx = { cfg: { slug: 'a' }, board: a.board } as never
    await ops.requestFor(ctx, ['TK-1', 'TK-2'], '性能测量')
    await a.board.updateTask('TK-1', 'pm', { status: 'cancelled', note: '不做了' })
    await ops.onTaskEvent(ctx, 'TK-1')
    await a.board.updateTask('TK-2', 'pm', { resources: [] })
    await ops.onTaskEvent(ctx, 'TK-2')
    expect(ops.snapshot().requests.map((r) => r.status)).toEqual(['cancelled', 'cancelled'])
    await expect(ops.requestFor(ctx, ['TK-1'], 'x')).rejects.toThrow('已结束')
  })

  it('interruptSession：写 Esc 中断当前一轮（不结束进程），1.5 秒后清空输入框；记时间线并告警', async () => {
    const b = await makeProject('b')
    const ops = makeOps()
    const ctx = { cfg: { slug: 'b' }, events: b.events } as never
    ops.interruptSession(ctx, 'b-w1', '测试')
    expect(writes).toEqual([{ name: 'b-w1', text: '\x1b' }])
    clock.advance(INTERRUPT_CLEAR_DELAY_MS - 1)
    expect(writes).toHaveLength(1)
    clock.advance(1)
    expect(writes).toEqual([
      { name: 'b-w1', text: '\x1b' },
      { name: 'b-w1', text: CLEAR_INPUT }
    ])
    await waitFor(async () => expect((await b.events.list()).map((e) => [e.kind, e.ref])).toContainEqual(['session_interrupted', 'b-w1']))
    expect(alerts[0]).toMatchObject({ slug: 'b', session: 'b-w1', label: '已中断会话当前一轮' })
    expect(alerts[0].detail).toContain('会话进程保留')
  })

  it('§10-6 重启：新实例从数据目录恢复锁状态与队列', async () => {
    const a = await makeProject('a')
    await mk(a, '性能测量')
    const ops = makeOps()
    await ops.start()
    const [req] = await ops.requestFor({ cfg: { slug: 'a' }, board: a.board } as never, ['TK-1'], '性能测量')
    await ops.service.decide(req.batch, 'approve')
    await advanceTo(ops, t(20))
    expect(ops.service.stateOf().phase).toBe('exclusive')
    ops.dispose()
    const again = makeOps()
    await again.start()
    expect(again.service.stateOf()).toMatchObject({ phase: 'exclusive', request: req.id })
    expect(await waitReason(again, a, 'TK-1')).toBeUndefined()
  })

  describe('授锁前检查任务可执行（TK-509）', () => {
    const ctxOf = (p: Proj): never => ({ cfg: { slug: p.slug }, board: p.board }) as never

    /** 申请并批准独占，返回申请号 */
    async function approved(ops: ResourceOps, p: Proj, id: string): Promise<string> {
      const [req] = await ops.requestFor(ctxOf(p), [id], '性能测量')
      await ops.service.decide(req.batch, 'approve')
      return req.id
    }

    it('复现：已批准申请 + 任务 blocked（自由文本 reason 引用 XR 编号）→ 可独占期开始时自动解除挂起、授锁、派单', async () => {
      const a = await makeProject('a')
      await mk(a, '性能测量')
      const ops = makeOps()
      await ops.start()
      const [pending] = await ops.requestFor(ctxOf(a), ['TK-1'], '性能测量')
      await a.board.updateTask('TK-1', 'a-worker', { status: 'blocked', waitFor: { reason: `等用户批准本机独占申请 ${pending.id}` } })
      await ops.service.decide(pending.batch, 'approve')
      await advanceTo(ops, t(20))
      expect(ops.service.stateOf()).toMatchObject({ phase: 'exclusive', request: pending.id })
      const task = await a.board.getTask('TK-1')
      expect(task.status).toBe('todo')
      expect(task.blockedOn).toBeUndefined()
      expect(task.body).toContain('独占已授权')
      expect(await waitReason(ops, a, 'TK-1')).toBeUndefined()
      expect(dispatchChecks).toBeGreaterThan(0)
    })

    it('结构化的 waitFor.resources：授锁时自动解除；界面等待原因取申请的实时状态', async () => {
      const a = await makeProject('a')
      await mk(a, '性能测量')
      const ops = makeOps()
      await ops.start()
      const id = await approved(ops, a, 'TK-1')
      await a.board.updateTask('TK-1', 'a-worker', { status: 'blocked', waitFor: { resources: [id] } })
      expect((await a.board.getTask('TK-1')).blockedOn).toEqual({ resources: [id] })
      await advanceTo(ops, t(13)) // 白天：对账不会把它解除
      expect((await a.board.getTask('TK-1')).status).toBe('blocked')
      await advanceTo(ops, t(20))
      expect((await a.board.getTask('TK-1')).status).toBe('todo')
      expect(ops.service.stateOf().phase).toBe('exclusive')
    })

    it('其他原因的挂起：不让出机器，通知申请方 Architect 一次；解除挂起后同一晚就让出', async () => {
      const a = await makeProject('a')
      const b = await makeProject('b')
      await mk(a, '性能测量')
      await mk(b, '共享任务')
      await run(b, 'TK-1', 'b-w1')
      b.runtimes.set('b-w1', 'busy')
      const ops = makeOps()
      await ops.start()
      const id = await approved(ops, a, 'TK-1')
      await a.board.updateTask('TK-1', 'a-worker', { status: 'blocked', waitFor: { reason: '等用户拍板方案' } })
      await advanceTo(ops, t(20))
      expect(ops.service.stateOf().phase).toBe('shared')
      expect((await b.board.getTask('TK-1')).status).toBe('in_progress') // 没有为它挂起别的项目
      const notes = injected.filter((x) => x.to === 'a-architect' && x.key.startsWith('resource-skipped'))
      expect(notes).toHaveLength(1)
      expect(notes[0].text).toContain(id)
      expect(notes[0].text).toContain('等用户拍板方案')
      await advanceTo(ops, t(23))
      expect(injected.filter((x) => x.key.startsWith('resource-skipped'))).toHaveLength(1)
      expect(ops.snapshot().history.some((h) => h.text.includes('跳过独占申请'))).toBe(true)
      // Architect 解除挂起 → 下一次推进就进入让出
      await a.board.updateTask('TK-1', 'a-architect', { status: 'todo' })
      await ops.service.tick()
      expect(ops.service.stateOf()).toMatchObject({ phase: 'yielding', request: id })
    })

    it('任务已结束（done / cancelled）：申请收尾，不让出', async () => {
      const a = await makeProject('a')
      await mk(a, '性能测量')
      await mk(a, '另一个')
      const ops = makeOps()
      await ops.start()
      const [r1, r2] = await ops.requestFor(ctxOf(a), ['TK-1', 'TK-2'], '性能测量')
      await ops.service.decide(r1.batch, 'approve')
      await run(a, 'TK-1', 'a-w1')
      await a.board.updateTask('TK-1', 'a-architect', { status: 'done' })
      await a.board.updateTask('TK-2', 'a-architect', { status: 'cancelled' })
      await advanceTo(ops, t(20))
      expect(ops.service.stateOf().phase).toBe('shared')
      const reqs = ops.snapshot().requests
      expect(reqs.find((x) => x.id === r1.id)?.status).toBe('done')
      expect(reqs.find((x) => x.id === r2.id)?.status).toBe('cancelled')
    })
  })

})

describe('独占时段模式下的通知文字（TK-583）', () => {
  const req: ExclusiveRequest = { id: 'XR-1', resource: 'local:compute', project: 'demo', task: 'TK-3', order: 0, batch: 'XR-1', reason: 'r', status: 'running', requestedAt: '2026-12-10T00:00:00.000Z' }

  it('没有结束时间时不写时间；禁止时写明等解除', () => {
    for (const text of [yieldNoticeMessage('TK-4', DEFAULT_LOCAL_COMPUTE, req, null, 15), reviewerYieldMessage(DEFAULT_LOCAL_COMPUTE, req, null, [])]) {
      expect(text).toContain('（demo TK-3）')
      expect(text).not.toMatch(/至 |NaN|undefined/)
    }
    expect(windowEndMessage('TK-3', { ...DEFAULT_LOCAL_COMPUTE, availability: 'never' })).toContain('当前已禁止独占，解除后继续')
    expect(taskSkippedMessage(req, '等话题', null)).toContain('解除挂起后自动排队执行')
  })
})
