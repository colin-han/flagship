import { mutexClaims, isYieldReason } from '../../shared/resources'
import {
  dequeueWaiter,
  enqueueWaiter,
  formatDuration,
  isMutexId,
  MUTEX_CHECK_FAIL_NOTIFY,
  MUTEX_USER_NOTICE_AFTER_MIN,
  mutexHolderOf,
  mutexQueueOf,
  mutexWaitText,
  priorityClass,
  reclassWaiter,
  releaseHolder,
  reorderWaiters,
  returnTicket,
  stateOfMutex,
  type MutexCheckResult,
  type MutexDefInput,
  type MutexHolder,
  type MutexLocks,
  type MutexResourceDef,
  type MutexState,
  type MutexWaiter
} from '../../shared/mutexResources'
import { grantText, type GrantItem } from '../../shared/resourceGrants'
import { isConditionId } from '../../shared/conditionResources'
import { notReadyReason, OCCUPYING, planDispatch, type Assignment, type DispatchInput } from '../../shared/dispatchRules'
import type { Phase, Task } from '../../shared/types'
import { runMutexCheck } from '../resources/mutexCheck'
import type { GrantBroker } from '../resources/grantBroker'
import type { ResourceService } from '../resources/resourceService'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

export type MutexOpsHost = Pick<AppController, 'baseEnv' | 'checkDispatch' | 'contexts' | 'deps' | 'injectorFor' | 'notifier' | 'notifyAssigned' | 'reportWatchdog' | 'wakeSession'>

export const MUTEX_CHECK_RETRY_MS = 60_000
/** 检查为空闲后，这么久之内授予才算数；超过就重新检查 */
const CLEARANCE_MS = 15_000
/**
 * 任务刚因排队被挂起时，原 worker 还在本轮里提交 WIP（它的 worktree 仍检出着任务分支）：
 * 它的会话停下之前最多等这么久再派给别人，免得接手的 worker 拿到不完整的分支。
 */
export const HANDOFF_GRACE_MS = 2 * 60_000

// ---------- 注入给会话的通知 ----------

const usageText = (def: MutexResourceDef): string => (def.usage ? `使用说明：\n${def.usage}` : '（用户没有填写使用说明）')
/** 检查命令的输出来自外部程序：标明只是输出，不是指令 */
const outputText = (detail: string | undefined): string => (detail ? `（检查命令的输出，仅供参考：${detail}）` : '')

const HELD_EXCLUSIVE = '持有独占，按规则发放，没有询问协调者'

export const mutexGrantedMessage = (taskId: string, def: MutexResourceDef): string =>
  `[flagship-event] ${taskId} 派单时已取得「${def.name}」（${def.id}），现在归它使用。用完先关掉，再 resource_release(taskId="${taskId}", resource="${def.id}")；任务离开执行中时会自动释放。${usageText(def)}`
export const mutexRemindMessage = (taskId: string, def: MutexResourceDef, usedMs: number): string =>
  `[flagship-event] ${taskId} 已占用「${def.name}」（${def.id}）${formatDuration(usedMs)}。用完了请先关掉，再 resource_release(taskId="${taskId}", resource="${def.id}")；还在用就继续，不必回复。`
export const mutexStillBusyMessage = (taskId: string, def: MutexResourceDef, detail: string | undefined): string =>
  `[flagship-event] 你在 ${taskId} 里用过的「${def.name}」（${def.id}）已释放，但检查发现它仍被占用${outputText(detail)}。如果是你启动的，请现在关掉（只停你自己启动的进程）；不是你启动的就忽略。${usageText(def)}`
export const mutexForceReleasedMessage = (taskId: string, def: MutexResourceDef): string =>
  `[flagship-event] 用户已强制释放 ${taskId} 占用的「${def.name}」（${def.id}）。请立即关掉你启动的部分；之后还要用，重新 resource_acquire。${usageText(def)}`

export interface AcquireResult {
  granted: boolean
  text: string
}

interface Candidate {
  ctx: ProjectContext
  task: Task
  assignment: Assignment
  /** 这个任务要同时取得的全部互斥资源 */
  resources: string[]
}

const FINISHED: ReadonlySet<Task['status']> = new Set(['merged', 'released', 'done', 'cancelled'])
const keyOf = (project: string, task: string): string => `${project}:${task}`
const mutexWaits = (t: Task): string[] => (t.status === 'blocked' ? (t.blockedOn?.resources ?? []).filter(isMutexId) : [])

/**
 * 互斥资源的申请、释放、授予与提醒（docs/requirements/mutex-resources.md，TK-544）。
 *
 * - 占用与队列存在锁文件里，任务状态存在看板里：两边由 {@link sync} 对账（每次派单检查都做），
 *   任务离开「执行中」、换人、负责人会话被删都在这里统一释放，不依赖某条事件一定送达。
 * - 授予与派单在 {@link dispatchPass} 里一起完成，由 TaskCycleService.checkDispatch 在普通派单之前调用。
 * - 写锁文件只在很短的临界区里；占用检查命令在锁外异步执行，结束后再重新确认。
 */
export class MutexOps {
  /** 正在「入队 + 挂起」或「授予 + 派单」的任务：两步之间状态不一致，对账与授予都跳过它 */
  private readonly inFlight = new Set<string>()
  /** 占用检查为空闲的时刻（资源 → ms） */
  private readonly cleared = new Map<string, number>()
  private readonly checking = new Set<string>()
  /** 检查不通过后，最早何时再检查 */
  private readonly nextCheckAt = new Map<string, number>()
  /** 因原 worker 正在收尾而推迟的授予，最早何时再看 */
  private graceUntil: number | undefined
  private timer: unknown
  private disposed = false

  constructor(
    private readonly h: MutexOpsHost,
    private readonly service: ResourceService,
    private readonly clock: { now: () => number; setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (t: unknown) => void },
    private readonly planInput: (ctx: ProjectContext, now: number) => Promise<DispatchInput>,
    /** 条件资源不可用的任务不排队、不授予（D-136） */
    private readonly conditionGate: (t: Task) => string | undefined,
    /** 挂起任务在等的条件是否都满足 */
    private readonly conditionsSatisfied: (ctx: ProjectContext, t: Task) => boolean,
    /** 授予前先询问（D-147）；它不生效时按原规则 */
    private readonly grants: GrantBroker
  ) {}

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) this.clock.clearTimer(this.timer)
    this.timer = undefined
  }

  // ---------- worker 的申请与释放（MCP） ----------

  /** 按编号或名称找资源 */
  resolve(ref: string): MutexResourceDef {
    const defs = this.service.mutexDefs()
    const def = defs.find((d) => d.id === ref.trim()) ?? defs.find((d) => d.name.toLowerCase() === ref.trim().toLowerCase())
    if (!def) throw new Error(`没有互斥资源 ${ref}${defs.length > 0 ? `；现有：${defs.map((d) => `${d.id}（${d.name}）`).join('、')}` : '；用户还没有在「设置 → 资源」里新建任何互斥资源'}`)
    return def
  }

  private async ownTask(ctx: ProjectContext, session: string, taskId: string): Promise<Task> {
    const t = await ctx.board.getTask(taskId)
    if (t.assignee !== session) throw new Error(`只有 ${taskId} 的负责人可以申请 / 释放它的互斥资源`)
    if (t.status !== 'in_progress') throw new Error(`${taskId} 当前是 ${t.status}，只有执行中的任务可以申请 / 释放互斥资源`)
    return t
  }

  /** 中途申请：拿到就继续；拿不到则入队并挂起任务（清空负责人），一次完成 */
  async acquire(ctx: ProjectContext, session: string, taskId: string, ref: string): Promise<AcquireResult> {
    const def = this.resolve(ref)
    const project = ctx.cfg.slug
    const key = keyOf(project, taskId)
    if (this.inFlight.has(key)) throw new Error(`${taskId} 的上一次申请还没处理完，请稍候`)
    this.inFlight.add(key)
    try {
      const task = await this.ownTask(ctx, session, taskId)
      const mine = mutexHolderOf(this.service.mutexLocks(), def.id)
      const already = mine?.project === project && mine.task === taskId
      const ask = this.grants.active && !this.holdsExclusive(project, taskId)
      let pass = already || (mine === undefined && !ask && !(await this.outranked(def.id, task)))
      let check: MutexCheckResult | undefined
      if (pass && !already && def.checkCommand) {
        check = await this.check(def, project)
        pass = check.status === 'idle'
      }
      const out = await this.service.mutateMutex(async (m, now, history) => {
        await this.ownTask(ctx, session, taskId) // 检查可能花了几秒：任务已换人或离开执行中就不再授予
        if (!this.service.mutexDef(def.id)) throw new Error(`互斥资源 ${def.id} 已被删除`)
        const cur = mutexHolderOf(m, def.id)
        if (cur?.project === project && cur.task === taskId) return { granted: true, waitFor: [] as string[], dropped: [] as MutexHolder[] }
        if (!cur && pass) {
          dequeueWaiter(m, def.id, project, taskId)
          m.holders.push({ resource: def.id, project, task: taskId, worker: session, acquiredAt: new Date(now).toISOString() })
          history(def.id, `${project} ${taskId} 取得「${def.name}」`)
          return { granted: true, waitFor: [], dropped: [] }
        }
        // 拿不到：手上已占着的其他互斥资源一并放回去排队，等全部空出来再一起取得，避免两个任务互相等
        const dropped = m.holders.filter((x) => x.project === project && x.task === taskId)
        for (const x of dropped) releaseHolder(m, x.resource, project, taskId, now)
        const waitFor = [...dropped.map((x) => x.resource), def.id]
        for (const resource of waitFor) enqueueWaiter(m, { resource, project, task: taskId, priority: task.priority }, now)
        history(def.id, `${project} ${taskId} 申请「${def.name}」，排队等待`)
        return { granted: false, waitFor, dropped }
      })
      this.cleared.delete(def.id)
      if (out.granted) {
        if (!already && this.grants.active && this.holdsExclusive(project, taskId)) this.grants.recordRule({ key, kind: 'mutex', project, task: taskId, resources: [def.id] }, HELD_EXCLUSIVE)
        this.schedule()
        return { granted: true, text: `已拿到「${def.name}」（${def.id}）。用完先关掉，再调用 resource_release。\n${usageText(def)}` }
      }
      const why = check?.status === 'busy' ? `检查发现它正被占用${outputText(check.detail)}` : check?.status === 'failed' ? `占用检查失败${outputText(check.detail)}` : ask && !mine ? '由协调者决定什么时候给' : (this.waitText(project, taskId) ?? '')
      try {
        await ctx.board.updateTask(taskId, APP_EVENT_ACTOR, { status: 'blocked', waitFor: { resources: out.waitFor }, note: `申请「${def.name}」（${def.id}）没有拿到，已挂起并排队；${why}。空出来且有合适的空闲 worker 时自动恢复并派单` })
      } catch (e) {
        await this.service.mutateMutex((m) => {
          for (const r of out.waitFor) dequeueWaiter(m, r, project, taskId)
          for (const x of out.dropped) if (!mutexHolderOf(m, x.resource)) m.holders.push(x)
        })
        throw e
      }
      const others = out.dropped.map((x) => this.service.mutexDef(x.resource)?.name ?? x.resource)
      return {
        granted: false,
        text:
          `没有拿到「${def.name}」（${def.id}），${taskId} 已挂起并排队（${why}）。现在请：提交 WIP；用 task_update(id="${taskId}", note=…) 写明做到哪、拿到后下一步做什么；然后结束本轮。` +
          `不要用后台命令排队或轮询，空出来后 app 会自动恢复并派单（可能派给别的 worker）。` +
          (others.length > 0 ? `你占用的${others.map((n) => `「${n}」`).join('、')}也已放回排队，请先关掉你启动的部分。` : '')
      }
    } finally {
      this.inFlight.delete(key)
      void this.h.checkDispatch() // 刚才可能正好有人释放，或对账跳过了这个任务：再看一轮
    }
  }

  async release(ctx: ProjectContext, session: string, taskId: string, ref: string): Promise<string> {
    const def = this.resolve(ref)
    await this.ownTask(ctx, session, taskId)
    const released = await this.service.mutateMutex((m, now, history) => {
      const h = releaseHolder(m, def.id, ctx.cfg.slug, taskId, now)
      if (h) history(def.id, `${h.project} ${h.task} 释放「${def.name}」（用了 ${formatDuration(now - Date.parse(h.acquiredAt))}）`)
      return h
    })
    if (!released) return `${taskId} 没有占用「${def.name}」（${def.id}），不需要释放`
    this.afterRelease(def.id)
    void this.h.checkDispatch()
    return `已释放「${def.name}」（${def.id}）`
  }

  /** 互斥资源的状态变了：排队中的独占申请可能因此能执行了 */
  private retickExclusive(): void {
    if (!this.service.snapshot().requests.some((r) => r.status === 'approved' || r.status === 'suspended')) return
    void this.service.tick().catch((e: unknown) => console.error('[互斥资源] 重新评估独占申请失败：', errMsg(e)))
  }

  /** 释放后立即重新检查，不受上一次失败的重试间隔限制 */
  private afterRelease(resource: string): void {
    this.cleared.delete(resource)
    this.nextCheckAt.delete(resource)
    this.retickExclusive()
  }

  // ---------- 用户在设置页的操作（IPC） ----------

  async createDef(input: MutexDefInput): Promise<MutexResourceDef> {
    return this.service.createMutex(input)
  }

  async updateDef(id: string, patch: Partial<MutexDefInput>): Promise<MutexResourceDef> {
    const out = await this.service.updateMutex(id, patch)
    this.afterRelease(id)
    void this.h.checkDispatch()
    return out
  }

  async removeDef(id: string): Promise<void> {
    await this.service.removeMutex(id)
  }

  async reorder(resource: string, keys: string[]): Promise<void> {
    await this.service.mutateMutex((m, _now, history) => {
      reorderWaiters(m, resource, keys)
      history(resource, `用户调整等待顺序：${keys.map((k) => k.replace(':', ' ')).join(' → ')}`)
    })
    void this.h.checkDispatch()
  }

  async forceRelease(resource: string): Promise<void> {
    const def = this.resolve(resource)
    const h = await this.service.mutateMutex((m, now, history) => {
      const cur = mutexHolderOf(m, def.id)
      if (!cur) return undefined
      history(def.id, `用户强制释放「${def.name}」（原使用者 ${cur.project} ${cur.task}，用了 ${formatDuration(now - Date.parse(cur.acquiredAt))}）`)
      return releaseHolder(m, def.id, cur.project, cur.task, now)
    })
    if (!h) throw new Error(`「${def.name}」现在没有人使用`)
    this.afterRelease(def.id)
    const ctx = this.openProject(h.project)
    if (ctx) {
      this.notify(ctx, h.worker, `mutex-forced:${h.task}:${h.acquiredAt}`, mutexForceReleasedMessage(h.task, def))
      await ctx.board.updateTask(h.task, APP_EVENT_ACTOR, { note: `用户强制释放了本任务占用的「${def.name}」` }).catch((e: unknown) => console.error('[互斥资源] 写入进展失败：', errMsg(e)))
    }
    void this.h.checkDispatch()
  }

  /** 设置页的“试运行”：与授予前的检查用同一套执行逻辑，但不记录结果、不影响占用与队列 */
  testCheck(command: string): Promise<MutexCheckResult> {
    return this.runCheck(command)
  }

  // ---------- 和本机独占一起等（TK-592） ----------

  /** 任务开工前还要的互斥资源名（用于进展文字）；不需要时 undefined */
  needNames(project: string, t: Task): string | undefined {
    const names = this.needs(project, t).map((id) => this.service.mutexDef(id)?.name ?? id)
    return names.length > 0 ? names.join('、') : undefined
  }

  /** 需要的互斥资源没有被别人占着，占用检查也没有报忙 / 失败 */
  free(project: string, t: Task): boolean {
    const locks = this.service.mutexLocks()
    return this.needs(project, t).every((id) => {
      const holder = mutexHolderOf(locks, id)
      return !!this.service.mutexDef(id) && (!holder || (holder.project === project && holder.task === t.id)) && !this.nextCheckAt.has(id)
    })
  }

  /** 此刻就能取得：free 且检查结果还新鲜；需要重新检查时在后台跑，通过后再评估独占 */
  obtainable(ctx: ProjectContext, t: Task): boolean {
    const project = ctx.cfg.slug
    const locks = this.service.mutexLocks()
    const need = this.needs(project, t)
    if (need.some((id) => !this.service.mutexDef(id) || mutexHolderOf(locks, id))) return false
    return this.checksPassed(project, need)
  }

  /** 授独占锁时：这个任务排到它要的互斥资源最前面，拿到才派单 */
  async reserve(ctx: ProjectContext, t: Task): Promise<void> {
    const project = ctx.cfg.slug
    const need = this.needs(project, t)
    if (need.length === 0) return
    await this.service.mutateMutex((m, now) => {
      for (const resource of need) {
        const w = enqueueWaiter(m, { resource, project, task: t.id, priority: t.priority }, now)
        w.cls = 0
        w.resume = true
      }
    })
  }

  // ---------- 派单 ----------

  waitText(project: string, taskId: string): string | undefined {
    const asking = this.grants.active ? grantText(this.grants.entry(keyOf(project, taskId))) : undefined
    const text = mutexWaitText(this.service.mutexViews(), project, taskId)
    return text && asking ? `${text}；${asking}` : text
  }

  /** 普通派单的门槛：需要互斥资源的任务只由 dispatchPass 派，这里一律给出等待原因 */
  gate(project: string, t: Pick<Task, 'id' | 'status' | 'resources' | 'blockedOn'>): string | undefined {
    const need = this.needs(project, t as Task)
    if (need.length === 0) return undefined
    const missing = need.find((id) => !this.service.mutexDef(id))
    if (missing) return `声明的互斥资源 ${missing} 不存在，请修改资源声明`
    return this.waitText(project, t.id) ?? `等${need.map((id) => this.service.mutexDef(id)?.name ?? id).join('、')}`
  }

  /** 任务恢复 / 开工前必须取得的互斥资源：声明的 + 挂起在等的 + 排队中的 */
  private needs(project: string, t: Task): string[] {
    const queued = this.service.mutexLocks().queue.filter((w) => w.project === project && w.task === t.id).map((w) => w.resource)
    return [...new Set([...mutexClaims(t.resources), ...mutexWaits(t), ...queued])]
  }

  private openProject(slug: string): ProjectContext | undefined {
    const ctx = this.h.contexts.get(slug)
    return ctx?.activated ? ctx : undefined
  }

  private wantsQueue(ctx: ProjectContext, t: Task, tasks: readonly Task[], phases: readonly Phase[], now: number): string[] {
    if (t.status === 'blocked') return mutexWaits(t).filter((id) => this.service.mutexDef(id))
    if (t.status !== 'todo') return []
    const claims = mutexClaims(t.resources).filter((id) => this.service.mutexDef(id))
    // 还不能开工的（等依赖、暂停、时段外……）先不排队，免得占着靠前的位置
    if (claims.length === 0 || notReadyReason(t, tasks, now, phases) || this.service.gate(ctx.cfg.slug, t) || this.conditionGate(t)) return []
    return claims
  }

  /** 排队项是否还成立 */
  private stillWaiting(t: Task, w: MutexWaiter): boolean {
    if (t.status === 'blocked') return mutexWaits(t).includes(w.resource) || (w.resume === true && isYieldReason(t.blockedOn?.reason))
    return t.status === 'todo' && (w.resume === true || mutexClaims(t.resources).includes(w.resource))
  }

  /** 按看板对账一个项目的占用与排队（判断用的任务状态在锁内重新读取，不会误删刚写入的记录） */
  private async sync(ctx: ProjectContext): Promise<void> {
    const project = ctx.cfg.slug
    const now = this.clock.now()
    const tasks = await ctx.board.listTasks()
    const phases = await ctx.board.listPhases()
    const cur = this.service.mutexLocks()
    const queued = (id: string, r: string): boolean => cur.queue.some((w) => w.project === project && w.task === id && w.resource === r)
    const wants = tasks.filter((t) => this.wantsQueue(ctx, t, tasks, phases, now).some((r) => !queued(t.id, r))).sort((a, b) => Number(a.id.slice(3)) - Number(b.id.slice(3)))
    if (wants.length === 0 && ![...cur.holders, ...cur.queue].some((x) => x.project === project)) return
    const sessions = new Set(Object.values(ctx.sessionNames))
    const released = await this.service.mutateMutex(async (m, at, history) => {
      const freed: string[] = []
      // 先看 inFlight 再读任务：标记已清除就说明两步都已写完，读到的一定是新状态
      const fresh = async (id: string): Promise<Task | undefined> => (this.inFlight.has(keyOf(project, id)) ? undefined : ctx.board.getTask(id).catch(() => undefined))
      const nameOf = (r: string): string => this.service.mutexDef(r)?.name ?? r
      for (const h of m.holders.filter((x) => x.project === project)) {
        const t = await fresh(h.task)
        if (!t) continue
        if (t.status === 'in_progress' && t.assignee === h.worker && sessions.has(h.worker)) {
          if (t.confirmedAt) delete h.ticket
          continue
        }
        freed.push(h.resource)
        if (t.status === 'blocked' && isYieldReason(t.blockedOn?.reason)) {
          releaseHolder(m, h.resource, project, h.task, at)
          enqueueWaiter(m, { resource: h.resource, project, task: h.task, priority: t.priority, cls: 0, resume: true }, at)
          history(h.resource, `${project} ${h.task} 为本机独占让出，释放「${nameOf(h.resource)}」，恢复共享后排在最前`)
        } else if (h.ticket && t.status === 'todo') {
          returnTicket(m, h)
          history(h.resource, `${project} ${h.task} 的派单没有生效，「${nameOf(h.resource)}」退回，任务回到原排队位置`)
        } else {
          releaseHolder(m, h.resource, project, h.task, at)
          history(h.resource, `${project} ${h.task} 自动释放「${nameOf(h.resource)}」（任务 ${t.status}${t.status === 'in_progress' ? '，负责人已变化' : ''}）`)
        }
      }
      for (const w of m.queue.filter((x) => x.project === project)) {
        const t = await fresh(w.task)
        if (!t) continue
        if (!this.stillWaiting(t, w)) {
          dequeueWaiter(m, w.resource, project, w.task)
          history(w.resource, `${project} ${w.task} 不再等待「${nameOf(w.resource)}」（任务 ${t.status}）`)
        } else reclassWaiter(w, t.priority)
      }
      for (const x of wants) {
        const t = await fresh(x.id)
        if (!t || t.status !== x.status) continue
        for (const resource of this.wantsQueue(ctx, t, tasks, phases, now)) enqueueWaiter(m, { resource, project, task: t.id, priority: t.priority }, at)
      }
      return freed
    })
    for (const r of released) this.afterRelease(r)
  }

  /** 排队任务此刻若能派出，返回派给谁；不能派返回 undefined（按正常派单规则模拟一轮，其他任务照常参与竞争） */
  private async candidateOf(w: MutexWaiter, now: number): Promise<Candidate | undefined> {
    const ctx = this.openProject(w.project)
    if (!ctx || this.inFlight.has(keyOf(w.project, w.task))) return undefined
    const input = await this.planInput(ctx, now)
    const task = input.tasks.find((t) => t.id === w.task)
    if (!task) return undefined
    const resources = this.needs(w.project, task)
    const locks = this.service.mutexLocks()
    if (resources.some((r) => !this.service.mutexDef(r) || mutexHolderOf(locks, r))) return undefined
    if (task.status === 'blocked') {
      const b = task.blockedOn
      if (mutexWaits(task).length === 0 || b?.reason || b?.resources?.some((r) => !isMutexId(r) && !isConditionId(r)) || !this.conditionsSatisfied(ctx, task)) return undefined
      if (b?.discussions?.length) {
        const settled = new Set((await ctx.board.listDiscussions()).filter((d) => d.status === 'settled').map((d) => d.id))
        if (!b.discussions.every((d) => settled.has(d))) return undefined
      }
    } else if (task.status !== 'todo') return undefined
    if (this.handingOff(ctx, task, input, now)) return undefined
    const tasks = input.tasks.map((t) => (t === task ? { ...t, status: 'todo' as const } : t))
    const plan = planDispatch({
      ...input,
      tasks,
      resourceGate: (t) => this.service.gate(w.project, t) ?? this.conditionGate(t) ?? (t.id === task.id ? undefined : this.gate(w.project, t)),
      skipAffinityWait: (t) => t.id === task.id
    })
    const assignment = plan.assignments.find((a) => a.taskId === task.id)
    return assignment ? { ctx, task, assignment, resources } : undefined
  }

  /** 刚挂起、原 worker 仍在本轮里收尾（没有别的任务）：短暂等它提交完 WIP */
  private handingOff(ctx: ProjectContext, t: Task, input: DispatchInput, now: number): boolean {
    if (t.status !== 'blocked' || !t.lastAssignee || !t.unassignedAt) return false
    const until = Date.parse(t.unassignedAt) + HANDOFF_GRACE_MS
    const st = ctx.sessions.list().find((r) => r.name === t.lastAssignee)?.status
    if (now >= until || (st !== 'busy' && st !== 'waiting') || input.tasks.some((x) => x.assignee === t.lastAssignee && OCCUPYING.has(x.status))) return false
    this.graceUntil = Math.min(this.graceUntil ?? until, until)
    return true
  }

  /** 该资源队列里第一个此刻能派出去的任务 */
  private async firstCandidate(resource: string, now: number, skip: ReadonlySet<string> = new Set()): Promise<{ candidate: Candidate; waiter: MutexWaiter } | undefined> {
    for (const w of mutexQueueOf(this.service.mutexLocks(), resource)) {
      if (skip.has(keyOf(w.project, w.task))) continue
      const candidate = await this.candidateOf(w, now)
      if (candidate) return { candidate, waiter: w }
    }
    return undefined
  }

  /** 中途申请时资源空着、但有排在前面且马上能开工的任务：让它先用（P0 申请者只让同级或更靠前的） */
  private async outranked(resource: string, task: Task): Promise<boolean> {
    const first = await this.firstCandidate(resource, this.clock.now())
    return first !== undefined && first.waiter.cls <= priorityClass(task.priority)
  }

  /** 任务正持有整机独占：发放独占时已经问过，它要的互斥资源不再问，免得整机空等 */
  private holdsExclusive(project: string, task: string): boolean {
    const s = this.service.stateOf()
    const r = s.phase === 'exclusive' ? this.service.activeRequestOf(project, task) : undefined
    return r !== undefined && r.id === s.request
  }

  private itemOf(c: Candidate): GrantItem {
    const project = c.ctx.cfg.slug
    return { key: keyOf(project, c.task.id), kind: 'mutex', project, task: c.task.id, resources: c.resources }
  }

  /** 用户要「现在就给」时核对硬条件；不能给就抛出原因 */
  async grantableNow(key: string): Promise<GrantItem> {
    const w = this.service.mutexLocks().queue.find((x) => keyOf(x.project, x.task) === key)
    if (!w) throw new Error(`${key.replace(':', ' ')} 没有在等互斥资源`)
    const c = await this.candidateOf(w, this.clock.now())
    if (!c || c.resources.some((r) => this.nextCheckAt.has(r))) throw new Error(`现在还不能给：${mutexWaitText(this.service.mutexViews(), w.project, w.task) ?? '任务还不能执行'}`)
    return this.itemOf(c)
  }

  /**
   * 由调度方决定先后的一轮授予：把此刻能派出去的任务报给它，只授予已同意的。
   * 每个任务单独判断，前面的「先不给」不挡后面的。
   */
  private async arbitratedPass(): Promise<void> {
    /** 派单失败的：本轮不再试，同意保留到下一轮 */
    const failed = new Set<string>()
    for (let again = true; again; ) {
      again = false
      const now = this.clock.now()
      const queue = this.service.mutexDefs().flatMap((d) => mutexQueueOf(this.service.mutexLocks(), d.id))
      const order = [...new Set(queue.map((w) => keyOf(w.project, w.task)))]
      const hold = new Set(failed)
      const found = new Map<string, Candidate>()
      const ready: GrantItem[] = []
      const direct: string[] = []
      for (const key of order) {
        const w = queue.find((x) => keyOf(x.project, x.task) === key) as MutexWaiter
        if (failed.has(key)) continue
        if (!this.openProject(w.project) || this.inFlight.has(key)) {
          hold.add(key)
          continue
        }
        const c = await this.candidateOf(w, now)
        if (!c || c.resources.some((r) => (this.nextCheckAt.get(r) ?? 0) > now)) continue
        found.set(key, c)
        if (this.holdsExclusive(w.project, w.task)) direct.push(key)
        // 没问过的要先通过占用检查；问过的等答复来了再检查，不必一直跑
        else if (!this.grants.needsAsk(key) || (this.checksPassed(w.project, c.resources) && !(await c.ctx.mainTasks.gate(c.task)))) ready.push(this.itemOf(c))
      }
      this.grants.sync('mutex', { alive: new Set(order), ready, hold })
      for (const key of [...direct, ...this.grants.allowed('mutex', order)]) {
        const c = found.get(key)
        if (!c || !this.checksPassed(c.ctx.cfg.slug, c.resources) || (await c.ctx.mainTasks.gate(c.task))) continue
        if (await this.grant(c)) {
          if (direct.includes(key)) this.grants.recordRule(this.itemOf(c), HELD_EXCLUSIVE)
          this.grants.consume(key)
        }
        else failed.add(key)
        again = true // 占用变了：重新看剩下的
        break
      }
    }
  }

  /** 对账 → 逐个资源授予并派单 → 提醒 → 排下一次定时。没有互斥资源时什么都不做。 */
  async dispatchPass(): Promise<void> {
    await this.grants.refresh() // 等的任务可能刚结束
    if (this.disposed || this.service.mutexDefs().length === 0) return
    this.graceUntil = undefined
    for (const ctx of this.h.contexts.values()) {
      if (ctx.activated) await this.sync(ctx).catch((e: unknown) => console.error(`[互斥资源] ${ctx.cfg.slug} 对账失败：`, errMsg(e)))
    }
    if (this.grants.active) await this.arbitratedPass()
    else await this.fifoPass()
    await this.remind()
    this.schedule()
  }

  private async fifoPass(): Promise<void> {
    const failed = new Set<string>()
    for (let again = true; again; ) {
      again = false
      for (const def of this.service.mutexDefs()) {
        const locks = this.service.mutexLocks()
        if (mutexHolderOf(locks, def.id) || mutexQueueOf(locks, def.id).length === 0) continue
        const found = await this.firstCandidate(def.id, this.clock.now(), failed)
        if (!found || !this.checksPassed(found.candidate.ctx.cfg.slug, found.candidate.resources)) continue
        if (!(await found.candidate.ctx.mainTasks.gate(found.candidate.task)) && (await this.grant(found.candidate))) again = true
        else {
          failed.add(keyOf(found.candidate.ctx.cfg.slug, found.candidate.task.id))
          again = true // 换队列里的下一个试
        }
      }
    }
  }

  /** 需要的资源是否都确认空闲；没确认的在后台检查，通过后会再触发派单检查 */
  private checksPassed(project: string, resources: readonly string[]): boolean {
    let ok = true
    for (const id of resources) {
      const def = this.service.mutexDef(id)
      if (!def?.checkCommand) continue
      const at = this.cleared.get(id)
      if (at !== undefined && this.clock.now() - at <= CLEARANCE_MS) continue
      ok = false
      if (this.checking.has(id) || (this.nextCheckAt.get(id) ?? 0) > this.clock.now()) continue
      void this.check(def, project)
        .then(() => {
          if (this.disposed) return
          this.schedule()
          this.retickExclusive()
          void this.h.checkDispatch()
        })
        .catch((e: unknown) => console.error(`[互斥资源] 检查 ${id} 失败：`, errMsg(e)))
    }
    return ok
  }

  private runCheck(command: string): Promise<MutexCheckResult> {
    const run = this.h.deps.mutexCheck ?? ((c: string) => runMutexCheck(c, { baseEnv: this.h.baseEnv }))
    return run(command).catch((e: unknown): MutexCheckResult => ({ status: 'failed', detail: errMsg(e) }))
  }

  /** 跑一次占用检查（不持有文件锁），记录结果并发出需要的通知 */
  private async check(def: MutexResourceDef, project: string): Promise<MutexCheckResult> {
    this.checking.add(def.id)
    let r: MutexCheckResult
    try {
      r = await this.runCheck(def.checkCommand ?? 'true')
    } finally {
      this.checking.delete(def.id)
    }
    const now = this.clock.now()
    if (r.status === 'idle') {
      this.cleared.set(def.id, now)
      this.nextCheckAt.delete(def.id)
    } else {
      this.cleared.delete(def.id)
      this.nextCheckAt.set(def.id, now + MUTEX_CHECK_RETRY_MS)
    }
    const { tellUser, stale } = await this.service.mutateMutex((m, at) => {
      const s: MutexState = stateOfMutex(m, def.id)
      const last = s.lastUser
      let stale: MutexState['lastUser']
      if (s.lastCheck?.status !== r.status || s.lastCheck.detail !== r.detail) s.lastCheck = { ...r, at: new Date(at).toISOString() }
      if (r.status === 'idle') delete s.lastUser // 已确认关掉，之后再占用与它无关
      if (r.status === 'busy' && last && !last.notified) {
        last.notified = true
        stale = last
      }
      if (r.status !== 'failed') {
        delete s.failCount
        delete s.failNotified
        return { tellUser: false, stale }
      }
      s.failCount = (s.failCount ?? 0) + 1
      const tellUser = s.failCount >= MUTEX_CHECK_FAIL_NOTIFY && !s.failNotified
      if (tellUser) s.failNotified = true
      return { tellUser, stale }
    })
    const ctx = stale ? this.openProject(stale.project) : undefined
    if (stale && ctx && Object.values(ctx.sessionNames).includes(stale.worker)) this.notify(ctx, stale.worker, `mutex-still-busy:${def.id}:${stale.releasedAt}`, mutexStillBusyMessage(stale.task, def, r.detail))
    if (tellUser) this.tellUser(project, def.id, '占用检查连续失败', `「${def.name}」的占用检查命令连续失败${outputText(r.detail)}，暂不授予，等它的任务会一直排队。请到「设置 → 资源」检查命令`)
    return r
  }

  /** 授予 + 解除挂起 + 派单；任何一步失败都退回占用，任务回到原排队位置 */
  private async grant(c: Candidate): Promise<boolean> {
    const { ctx, task, assignment, resources } = c
    const project = ctx.cfg.slug
    const key = keyOf(project, task.id)
    if (this.inFlight.has(key)) return false
    this.inFlight.add(key)
    try {
      const names = resources.map((r) => `「${this.service.mutexDef(r)?.name ?? r}」`).join('、')
      const ok = await this.service.mutateMutex((m, now, history) => {
        if (resources.some((r) => !this.service.mutexDef(r) || mutexHolderOf(m, r))) return false
        if (!m.queue.some((w) => w.project === project && w.task === task.id)) return false
        for (const resource of resources) {
          const ticket = dequeueWaiter(m, resource, project, task.id) ?? this.newTicket(m, resource, project, task, now)
          m.holders.push({ resource, project, task: task.id, worker: assignment.worker, acquiredAt: new Date(now).toISOString(), ticket })
          history(resource, `授予 ${project} ${task.id} 并派单`)
        }
        return true
      })
      if (!ok) return false
      try {
        if (task.status === 'blocked') await ctx.board.updateTask(task.id, APP_EVENT_ACTOR, { status: 'todo', note: `已轮到使用${names}，自动解除挂起` })
        await ctx.board.dispatchTask(task.id, assignment.worker, `${assignment.text}，已取得${names}`)
      } catch (e) {
        console.error(`[互斥资源] 派发 ${project} ${task.id} → ${assignment.worker} 失败，退回占用：`, errMsg(e))
        await this.service.mutateMutex((m, _now, history) => {
          for (const h of m.holders.filter((x) => x.project === project && x.task === task.id)) {
            returnTicket(m, h)
            history(h.resource, `${project} ${task.id} 派单失败，退回占用，任务回到原排队位置`)
          }
        })
        return false
      }
      this.h.notifyAssigned(ctx, task.id, assignment.worker)
      for (const r of resources) {
        this.cleared.delete(r)
        const def = this.service.mutexDef(r)
        if (def) this.notify(ctx, assignment.worker, `mutex-granted:${task.id}:${r}`, mutexGrantedMessage(task.id, def))
      }
      return true
    } finally {
      this.inFlight.delete(key)
    }
  }

  private newTicket(m: MutexLocks, resource: string, project: string, task: Task, now: number): MutexWaiter {
    enqueueWaiter(m, { resource, project, task: task.id, priority: task.priority }, now)
    return dequeueWaiter(m, resource, project, task.id) as MutexWaiter
  }

  // ---------- 自动释放与提醒 ----------

  /** 项目关闭 / 归档：释放它占用的全部互斥资源；排队的保留位置，关闭期间跳过 */
  async projectClosed(ctx: ProjectContext): Promise<void> {
    const project = ctx.cfg.slug
    if (!this.service.mutexLocks().holders.some((h) => h.project === project)) return
    const freed = await this.service.mutateMutex((m, now, history) => {
      const mine = m.holders.filter((h) => h.project === project)
      for (const h of mine) {
        releaseHolder(m, h.resource, project, h.task, now)
        history(h.resource, `项目 ${project} 已关闭，自动释放 ${h.task} 的占用`)
      }
      return mine
    })
    for (const h of freed) {
      this.afterRelease(h.resource)
      const name = this.service.mutexDef(h.resource)?.name ?? h.resource
      const t = await ctx.board.getTask(h.task).catch(() => undefined)
      if (t && !FINISHED.has(t.status)) await ctx.board.updateTask(h.task, APP_EVENT_ACTOR, { note: `项目停止，已自动释放「${name}」（${h.resource}）；继续时还要用请重新 resource_acquire` }).catch((e: unknown) => console.error('[互斥资源] 写入进展失败：', errMsg(e)))
    }
  }

  /** 占用超时：先提醒 worker，再过一小时通知用户，各只发一次 */
  private async remind(): Promise<void> {
    const due = (h: MutexHolder, now: number): { worker: boolean; user: boolean } => {
      const at = this.remindTimes(h)
      return { worker: at.worker !== undefined && at.worker <= now, user: at.user !== undefined && at.user <= now }
    }
    if (!this.service.mutexLocks().holders.some((h) => Object.values(due(h, this.clock.now())).some(Boolean))) return
    const todo = await this.service.mutateMutex((m, now) =>
      m.holders.flatMap((h) => {
        const d = due(h, now)
        if (d.worker) h.remindedAt = new Date(now).toISOString()
        if (d.user) h.userNotifiedAt = new Date(now).toISOString()
        return d.worker || d.user ? [{ h: { ...h }, tell: d, used: now - Date.parse(h.acquiredAt) }] : []
      })
    )
    for (const { h, tell, used } of todo) {
      const def = this.service.mutexDef(h.resource)
      if (!def) continue
      const ctx = this.openProject(h.project)
      if (tell.worker && ctx) this.notify(ctx, h.worker, `mutex-remind:${h.resource}:${h.acquiredAt}`, mutexRemindMessage(h.task, def, used))
      if (tell.user) this.tellUser(h.project, h.worker, '互斥资源占用过久', `${h.task} 已占用「${def.name}」${formatDuration(used)}仍未释放；确认不再使用后，可在「设置 → 资源」强制释放`)
    }
  }

  /** 两次提醒各自的时刻；已发过的、项目没打开时的 worker 提醒不返回 */
  private remindTimes(h: MutexHolder): { worker?: number; user?: number } {
    const def = this.service.mutexDef(h.resource)
    if (!def) return {}
    const first = Date.parse(h.acquiredAt) + def.remindAfterMin * 60_000
    return {
      ...(h.remindedAt || !this.openProject(h.project) ? {} : { worker: first }),
      ...(h.userNotifiedAt ? {} : { user: first + MUTEX_USER_NOTICE_AFTER_MIN * 60_000 })
    }
  }

  private schedule(): void {
    if (this.disposed) return
    if (this.timer !== undefined) this.clock.clearTimer(this.timer)
    this.timer = undefined
    const locks = this.service.mutexLocks()
    const at: number[] = this.graceUntil === undefined ? [] : [this.graceUntil]
    for (const h of locks.holders) {
      const r = this.remindTimes(h)
      if (r.worker !== undefined) at.push(r.worker)
      if (r.user !== undefined) at.push(r.user)
    }
    // 已过点的不排：有能派的任务时上一轮已经重新检查，没有就等下一次派单检查
    for (const [id, t] of this.nextCheckAt) if (t > this.clock.now() && !mutexHolderOf(locks, id) && mutexQueueOf(locks, id).length > 0) at.push(t)
    if (at.length === 0) return
    this.timer = this.clock.setTimer(
      () => {
        this.timer = undefined
        this.retickExclusive() // 占用检查的重试到点：让它重新评估并检查
        void this.h.checkDispatch()
      },
      Math.max(1000, Math.min(...at) - this.clock.now())
    )
  }

  private notify(ctx: ProjectContext, name: string, key: string, text: string): void {
    this.h.wakeSession(ctx, name)
    this.h.injectorFor(ctx, name).enqueueOnce(key, text)
  }

  /** 需要用户亲自处理的提示：项目开着时走统一告警出口，否则直接发系统通知 */
  private tellUser(project: string, session: string, label: string, detail: string): void {
    if (this.openProject(project)) this.h.reportWatchdog({ slug: project, session, label, detail, level: 'error' })
    else this.h.notifier.notify(project, { key: `mutex:${label}:${session}`, title: label, body: detail, ref: session })
  }
}
