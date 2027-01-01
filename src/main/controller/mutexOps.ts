import { occupiesWorker, isTaskClosed } from '@flagship/board-core'
import { isWorkingStatus } from '../../shared/sessionState'
import { mutexClaims, isYieldReason, type ExclusiveRequest } from '../../shared/resources'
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
import { grantText, grantWaitPhrase, type GrantDeferral, type GrantItem } from '../../shared/resourceGrants'
import { isConditionId } from '../../shared/conditionResources'
import { notReadyReason, planDispatch, type Assignment, type DispatchInput } from '../../shared/dispatchRules'
import type { Phase, Task } from '../../shared/types'
import { runMutexCheck } from '../resources/mutexCheck'
import type { GrantBroker } from '../resources/grantBroker'
import type { ResourceService } from '../resources/resourceService'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import { runningProject } from './projectRunning'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'
import type { MessageKind } from '../project/delivery'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

export type MutexOpsHost = Pick<AppController, 'baseEnv' | 'checkDispatch' | 'contexts' | 'deps' | 'deliver' | 'notifier' | 'notifyAssigned' | 'reportWatchdog' | 'wakeSession'>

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

export const mutexGrantedMessage = (taskId: string, def: MutexResourceDef): string =>
  `${FLAGSHIP_EVENT} ${taskId} 派单时已取得「${def.name}」（${def.id}），现在归它使用。用完先关掉，再 resource_release(taskId="${taskId}", resource="${def.id}")；任务离开执行中时会自动释放。${usageText(def)}`
/** 持有本机独占的任务等到了答复：没有挂起过，原地继续 */
export const mutexHeldGrantedMessage = (taskId: string, def: MutexResourceDef): string =>
  `${FLAGSHIP_EVENT} ${taskId} 已拿到「${def.name}」（${def.id}），本机独占也还在，请继续。用完先关掉，再 resource_release(taskId="${taskId}", resource="${def.id}")。${usageText(def)}`
export const jointSuspendedMessage = (taskId: string, names: string, why: string, graceMin: number): string =>
  `${FLAGSHIP_EVENT} ${taskId} 申请的互斥资源现在不能给（${why}），任务已挂起，本机独占也要让出来。请立即：关掉正在使用的互斥资源，提交 WIP，停掉你自己启动的进程，用 task_update(id="${taskId}", note=…) 写明做到哪、恢复后下一步做什么以保存进度，然后结束本轮。` +
  `最多等 ${graceMin} 分钟，之后仍在运行会中断当前一轮并释放独占。app 已登记一起申请本机独占和${names}，不用重新申请或批准；两个都能给时自动恢复派单。`
export const mutexRemindMessage = (taskId: string, def: MutexResourceDef, usedMs: number): string =>
  `${FLAGSHIP_EVENT} ${taskId} 已占用「${def.name}」（${def.id}）${formatDuration(usedMs)}。用完了请先关掉，再 resource_release(taskId="${taskId}", resource="${def.id}")；还在用就继续，不必回复。`
export const mutexStillBusyMessage = (taskId: string, def: MutexResourceDef, detail: string | undefined): string =>
  `${FLAGSHIP_EVENT} 你在 ${taskId} 里用过的「${def.name}」（${def.id}）已释放，但检查发现它仍被占用${outputText(detail)}。如果是你启动的，请现在关掉（只停你自己启动的进程）；不是你启动的就忽略。${usageText(def)}`
export const mutexForceReleasedMessage = (taskId: string, def: MutexResourceDef): string =>
  `${FLAGSHIP_EVENT} 用户已强制释放 ${taskId} 占用的「${def.name}」（${def.id}）。请立即关掉你启动的部分；之后还要用，重新 resource_acquire。${usageText(def)}`

export interface AcquireResult {
  granted: boolean
  text: string
}

interface Candidate {
  ctx: ProjectContext
  task: Task
  /** 派给谁；持有独占、原地等着的任务不用派 */
  assignment?: Assignment
  /** 持有独占、原地等着的 worker（会话名） */
  held?: string
  /** 这个任务要同时取得的全部互斥资源 */
  resources: string[]
}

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
    private readonly grants: GrantBroker,
    /** app 还在启动恢复项目 */
    private readonly restoring: () => boolean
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
      const ask = this.grants.active
      if (ask && !already && this.exclusiveOf(project, taskId)) return await this.acquireHeld(ctx, session, task, def)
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

  /** 持有本机独占的任务申请：先问协调者，期间保留独占、不挂起；此刻就用不了的不空占整机，直接改为联合申请 */
  private async acquireHeld(ctx: ProjectContext, session: string, task: Task, def: MutexResourceDef): Promise<AcquireResult> {
    const project = ctx.cfg.slug
    const taken = mutexHolderOf(this.service.mutexLocks(), def.id) !== undefined
    const probe = !taken && def.checkCommand ? await this.check(def, project) : undefined
    // 正被占用、检查没通过：不等协调者，直接挂起并释放全部资源（D-147 §7），文字要按这个写（TK-683）
    const reason = taken ? `正被别的任务占用` : probe === undefined || probe.status === 'idle' ? undefined : probe.status === 'busy' ? `检查发现它正被占用${outputText(probe.detail)}` : `占用检查失败${outputText(probe.detail)}`
    await this.ownTask(ctx, session, task.id)
    const fresh = await this.service.mutateMutex((m, now, history) => {
      if (!this.service.mutexDef(def.id)) throw new Error(`互斥资源 ${def.id} 已被删除`)
      if (m.queue.some((w) => w.resource === def.id && w.project === project && w.task === task.id)) return false
      enqueueWaiter(m, { resource: def.id, project, task: task.id, priority: task.priority, cls: 0, held: session }, now)
      history(def.id, `${project} ${task.id} 持有本机独占，申请「${def.name}」`)
      return true
    })
    if (reason !== undefined) {
      if (fresh) await ctx.board.updateTask(task.id, APP_EVENT_ACTOR, { note: `申请「${def.name}」（${def.id}）没有拿到：${reason}。${task.id} 会被挂起并释放持有的全部资源，之后一起再申请` })
      return {
        granted: false,
        text: `没有拿到「${def.name}」（${def.id}）：${reason}。${task.id} 会被挂起并释放持有的全部资源，之后一起再申请，不等协调者决定。现在请：提交 WIP；用 task_update(id="${task.id}", note=…) 写明做到哪、拿到后下一步做什么；然后结束本轮。不要用后台命令排队或轮询。`
      }
    }
    if (fresh) await ctx.board.updateTask(task.id, APP_EVENT_ACTOR, { note: `申请「${def.name}」（${def.id}），等协调者决定；期间保留本机独占，不挂起` })
    return {
      granted: false,
      text:
        `「${def.name}」（${def.id}）要等协调者决定，一般很快，最多约 10 分钟。期间 ${task.id} 保留独占、不挂起：可以先做不需要它的部分，没有就结束本轮，结果会通知你；拿到之前不要启动它，也不要轮询。` +
        `协调者先不给时，app 会通知你保存进度并释放独占，以后两个一起给。`
    }
  }

  /** 不再等：撤掉持有独占时的申请 */
  private dropHeld(project: string, task: string, resource: string): Promise<boolean> {
    return this.service.mutateMutex((m, _now, history) => {
      const w = m.queue.find((x) => x.resource === resource && x.project === project && x.task === task && x.held !== undefined)
      if (!w) return false
      dequeueWaiter(m, resource, project, task)
      history(resource, `${project} ${task} 取消申请`)
      return true
    })
  }

  async release(ctx: ProjectContext, session: string, taskId: string, ref: string): Promise<string> {
    const def = this.resolve(ref)
    await this.ownTask(ctx, session, taskId)
    const released = await this.service.mutateMutex((m, now, history) => {
      const h = releaseHolder(m, def.id, ctx.cfg.slug, taskId, now)
      if (h) history(def.id, `${h.project} ${h.task} 释放「${def.name}」（用了 ${formatDuration(now - Date.parse(h.acquiredAt))}）`)
      return h
    })
    if (!released && (await this.dropHeld(ctx.cfg.slug, taskId, def.id))) return `已取消 ${taskId} 对「${def.name}」（${def.id}）的申请`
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
    return runningProject(this.h.contexts, slug)
  }

  private wantsQueue(ctx: ProjectContext, t: Task, tasks: readonly Task[], phases: readonly Phase[], now: number): string[] {
    if (t.status === 'blocked') return this.voided(ctx.cfg.slug, t) ? [] : mutexWaits(t).filter((id) => this.service.mutexDef(id))
    if (t.status !== 'todo') return []
    const claims = mutexClaims(t.resources).filter((id) => this.service.mutexDef(id))
    // 还不能开工的（等依赖、暂停、时段外……）先不排队，免得占着靠前的位置
    if (claims.length === 0 || notReadyReason(t, tasks, now, phases) || this.service.gate(ctx.cfg.slug, t) || this.conditionGate(t)) return []
    return claims
  }

  /** 挂起的任务在等的独占申请已经撤回：和它一起等的互斥资源也不再排 */
  private voided(project: string, t: Task): boolean {
    return t.blockedOn?.resources?.some((r) => r.startsWith('XR-')) === true && !this.service.activeRequestOf(project, t.id)
  }

  /** 排队项是否还成立 */
  private stillWaiting(t: Task, w: MutexWaiter): boolean {
    if (w.held !== undefined) return t.status === 'in_progress' && t.assignee === w.held
    if (t.status === 'blocked' && this.voided(w.project, t)) return false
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
    if (w.held !== undefined) {
      const wanted = this.heldWants(w.project, w.task)
      const ok = task.status === 'in_progress' && task.assignee === w.held && wanted.every((r) => this.service.mutexDef(r) && !mutexHolderOf(locks, r))
      return ok ? { ctx, task, held: w.held, resources: wanted } : undefined
    }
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
    if (now >= until || (st === undefined || !isWorkingStatus(st)) || input.tasks.some((x) => x.assignee === t.lastAssignee && occupiesWorker(x))) return false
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

  /** 任务正持有本机独占时，返回它的申请 */
  private exclusiveOf(project: string, task: string): ExclusiveRequest | undefined {
    const s = this.service.stateOf()
    const r = s.phase === 'exclusive' ? this.service.activeRequestOf(project, task) : undefined
    return r?.status === 'running' && r.id === s.request ? r : undefined
  }

  /** 持有独占、原地等着的任务要的互斥资源 */
  private heldWants(project: string, task: string): string[] {
    return this.service.mutexLocks().queue.filter((w) => w.project === project && w.task === task && w.held !== undefined).map((w) => w.resource)
  }

  /** 协调者已经同意和独占一起给 */
  private jointlyAllowed(c: Candidate): boolean {
    const r = c.held === undefined ? this.exclusiveOf(c.ctx.cfg.slug, c.task.id) : undefined
    return !!r?.joint && !r.handback && c.resources.every((x) => r.joint?.mutexes.includes(x))
  }

  // ---------- 联合申请（D-147）：持有独占的任务拿不到互斥资源时，交回独占，以后两个一起给 ----------

  /**
   * 核对持有独占、又在等互斥资源的任务：先不给或此刻用不了的改为联合申请；独占已经没了的按普通申请挂起排队。
   * 全部依据落盘的状态判断，中途退出后重启会接着做。
   */
  private async settleHolders(): Promise<void> {
    const failed = (what: string) => (e: unknown) => console.error(`[互斥资源] ${what}失败，下一轮再试：`, errMsg(e))
    for (const r of this.service.snapshot().requests) if (r.joint) await this.reconcileJoint(r).catch(failed(`核对联合申请 ${r.id} `))
    const seen = new Set<string>()
    for (const w of [...this.service.mutexLocks().queue]) {
      const key = keyOf(w.project, w.task)
      const ctx = this.openProject(w.project)
      if (seen.has(key) || this.inFlight.has(key) || !ctx) continue
      seen.add(key)
      const xr = this.exclusiveOf(w.project, w.task)
      if ((!xr && w.held === undefined) || xr?.handback) continue
      const t = await ctx.board.getTask(w.task).catch(() => undefined)
      if (!t) continue
      const locks = this.service.mutexLocks()
      const wants = w.held === undefined ? this.needs(w.project, t) : this.heldWants(w.project, w.task)
      const stuck = wants.some((id) => !this.service.mutexDef(id) || mutexHolderOf(locks, id) || this.nextCheckAt.has(id))
      // 已有联合申请的：以它为准，留着的旧答复不算
      const deferred = this.grants.active && !xr?.joint ? this.grants.entry(key)?.deferred : undefined
      // 还没派出的由 handBackStalled 退回；同时写着等独占的正由授锁流程处理
      const idle = t.status === 'todo' || t.blockedOn?.resources?.some((x) => x.startsWith('XR-'))
      if (w.held !== undefined && (!xr || (!this.grants.active && stuck))) await this.suspendHeld(ctx, t, wants).catch(failed(`挂起 ${key} `))
      else if (xr && this.grants.active && (deferred || (stuck && !idle))) await this.beginJoint(ctx, t, xr, deferred).catch(failed(`为 ${key} 登记联合申请`))
    }
  }

  /** 已经没有独占（或不再由协调者安排）：和普通的中途申请一样挂起排队 */
  private async suspendHeld(ctx: ProjectContext, t: Task, wants: string[]): Promise<void> {
    const names = this.namesOf(wants)
    await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { status: 'blocked', waitFor: { resources: wants }, note: `没有拿到${names}，已挂起并排队；空出来且有合适的空闲 worker 时自动恢复并派单` })
    await this.service.mutateMutex((m) => {
      for (const w of m.queue) if (w.project === ctx.cfg.slug && w.task === t.id) this.unhold(w)
    })
    if (t.assignee) this.notify(ctx, t.assignee, `mutex-suspended:${t.id}:${this.clock.now()}`, `${FLAGSHIP_EVENT} ${t.id} 申请的${names}没有拿到，任务已挂起并排队。请提交 WIP，用 task_update(id="${t.id}", note=…) 写明做到哪、拿到后下一步做什么，然后结束本轮；空出来后 app 会自动恢复并派单。`)
  }

  /** 改为普通排队：按任务优先级分级，不再排最前 */
  private unhold(w: MutexWaiter): void {
    delete w.held
    w.cls = priorityClass(w.priority)
  }

  private namesOf(ids: readonly string[]): string {
    return ids.map((id) => `「${this.service.mutexDef(id)?.name ?? id}」`).join('、')
  }

  /**
   * 登记联合申请。一次写盘里完成：释放已占着的互斥资源、全部排队、申请记下要一起给的资源并开始交回独占；
   * 独占要等任务挂起、worker 收尾后才真正释放（stepLock），所以不会出现释放了却没有登记的情况。
   */
  private async beginJoint(ctx: ProjectContext, t: Task, xr: ExclusiveRequest, deferred: GrantDeferral | undefined): Promise<void> {
    const project = ctx.cfg.slug
    const worker = t.status === 'in_progress' ? t.assignee : undefined
    const graceMs = (this.service.def()?.preemptGraceMin ?? 0) * 60_000
    const mine = this.service.mutexLocks().holders.filter((h) => h.project === project && h.task === t.id).map((h) => h.resource)
    const mutexes = [...new Set([...mine, ...this.needs(project, t)])].filter((id) => this.service.mutexDef(id))
    const joint = await this.service.mutateMutex((m, now, history, requests) => {
      const r = requests.find((x) => x.id === xr.id)
      if (r?.status !== 'running' || r.handback) return undefined
      for (const id of mutexes) {
        releaseHolder(m, id, project, t.id, now)
        this.unhold(enqueueWaiter(m, { resource: id, project, task: t.id, priority: t.priority }, now))
        history(id, `${project} ${t.id} 改为和本机独占一起申请`)
      }
      r.joint = { mutexes, ...(deferred ? { deferred: structuredClone(deferred) } : {}) }
      r.handback = { at: new Date(now).toISOString(), until: new Date(now + graceMs).toISOString(), ...(worker === undefined ? {} : { worker }) }
      return structuredClone(r)
    })
    for (const id of mine) this.afterRelease(id)
    if (joint) await this.reconcileJoint(joint)
    void this.service.tick().catch((e: unknown) => console.error('[互斥资源] 交回独占失败：', errMsg(e)))
  }

  /** 让任务状态和已登记的联合申请一致：还没挂起的挂起并通知 worker；申请撤回的说明作废 */
  private async reconcileJoint(r: ExclusiveRequest): Promise<void> {
    const ctx = this.openProject(r.project)
    const joint = r.joint
    if (!ctx || !joint) return
    const t = await ctx.board.getTask(r.task).catch(() => undefined)
    if (!t) return
    if (r.status === 'cancelled' || r.status === 'done') {
      await this.service.mutateMutex((_m, _now, _history, requests) => {
        const x = requests.find((y) => y.id === r.id)
        if (x) delete x.joint
      })
      if (!isTaskClosed(t)) await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { note: `独占申请 ${r.id} 已撤回，和${this.namesOf(joint.mutexes)}的联合申请作废；任务保持${t.status === 'blocked' ? '挂起，由 Architect 决定怎么继续' : '现状'}` })
      return
    }
    const leaving = r.status === 'running' && r.handback !== undefined
    if (!(t.status === 'in_progress' && (leaving || r.status !== 'running')) && !(t.status === 'todo' && leaving) && !(leaving && t.status === 'blocked' && !t.blockedOn?.resources?.includes(r.id))) return
    const names = this.namesOf(joint.mutexes)
    const why = joint.deferred ? `协调者先不给：${joint.deferred.reason}（${grantWaitPhrase(joint.deferred.wait)}）` : `${names}此刻用不了`
    await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, {
      ...(t.status === 'blocked' ? {} : { status: 'blocked' as const }),
      waitFor: { resources: [r.id, ...joint.mutexes] },
      note: `${why}。已挂起并释放本机独占和占着的互斥资源，改为一起申请本机独占（${r.id}，沿用原来的批准）和${names}，两个都能给时自动恢复`
    })
    if (t.status === 'in_progress' && t.assignee) this.notify(ctx, t.assignee, `joint:${t.id}:${r.handback?.at ?? r.id}`, jointSuspendedMessage(t.id, names, why, this.service.def()?.preemptGraceMin ?? 0))
  }

  private itemOf(c: Candidate): GrantItem {
    const project = c.ctx.cfg.slug
    return { key: keyOf(project, c.task.id), kind: 'mutex', project, task: c.task.id, resources: c.resources, ...(this.exclusiveOf(project, c.task.id) ? { holding: true as const } : {}) }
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
      const gone = new Set<string>()
      for (const key of order) {
        const w = queue.find((x) => keyOf(x.project, x.task) === key) as MutexWaiter
        if (failed.has(key)) continue
        const stopped = !this.openProject(w.project)
        // 项目没有运行：不询问，已经在问的作废（启动恢复中的保持现状）
        if (stopped && !this.restoring()) {
          gone.add(key)
          continue
        }
        if (stopped || this.inFlight.has(key)) {
          hold.add(key)
          continue
        }
        const c = await this.candidateOf(w, now)
        if (!c || c.resources.some((r) => (this.nextCheckAt.get(r) ?? 0) > now)) continue
        found.set(key, c)
        if (this.jointlyAllowed(c)) direct.push(key)
        // 没问过的要先通过占用检查；问过的等答复来了再检查，不必一直跑
        else if (!this.grants.needsAsk(key) || (this.checksPassed(w.project, c.resources) && !(await this.taskHeld(c)))) ready.push(this.itemOf(c))
      }
      // 有联合申请的由独占那条一起问，不单独留记录
      const alone = order.filter((key) => !gone.has(key) && !this.service.snapshot().requests.some((r) => r.joint && keyOf(r.project, r.task) === key && this.service.activeRequestOf(r.project, r.task)?.id === r.id))
      this.grants.sync('mutex', { alive: new Set(alone), ready, hold })
      for (const key of [...direct, ...this.grants.allowed('mutex', order)]) {
        const c = found.get(key)
        if (!c || !this.checksPassed(c.ctx.cfg.slug, c.resources) || (await this.taskHeld(c))) continue
        if (await this.grant(c)) this.grants.consume(key)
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
    await this.settleHolders()
    if (this.grants.active) await this.arbitratedPass()
    else await this.fifoPass()
    await this.remind()
    this.schedule()
  }

  /** 父任务分支还没同步好，先不派；原地等着的任务已经在做，不受影响 */
  private async taskHeld(c: Candidate): Promise<boolean> {
    return c.held === undefined && (await c.ctx.parentTasks.gate(c.task)) !== undefined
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
        if (!(await this.taskHeld(found.candidate)) && (await this.grant(found.candidate))) again = true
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
    if (stale && ctx && Object.values(ctx.sessionNames).includes(stale.worker)) this.notify(ctx, stale.worker, `mutex-still-busy:${def.id}:${stale.releasedAt}`, mutexStillBusyMessage(stale.task, def, r.detail), 'reminder')
    if (tellUser) this.tellUser(project, def.id, '占用检查连续失败', `「${def.name}」的占用检查命令连续失败${outputText(r.detail)}，暂不授予，等它的任务会一直排队。请到「设置 → 资源」检查命令`)
    return r
  }

  /** 授予 + 解除挂起 + 派单；任何一步失败都退回占用，任务回到原排队位置 */
  private async grant(c: Candidate): Promise<boolean> {
    const { ctx, task, assignment, resources } = c
    if (c.held !== undefined) return this.grantHeld(c, c.held)
    if (!assignment) return false
    const project = ctx.cfg.slug
    const key = keyOf(project, task.id)
    if (this.inFlight.has(key)) return false
    this.inFlight.add(key)
    try {
      const names = `${this.exclusiveOf(project, task.id) ? '本机独占和' : ''}${this.namesOf(resources)}`
      let joint: ExclusiveRequest['joint']
      const ok = await this.service.mutateMutex((m, now, history, requests) => {
        if (resources.some((r) => !this.service.mutexDef(r) || mutexHolderOf(m, r))) return false
        if (!m.queue.some((w) => w.project === project && w.task === task.id)) return false
        for (const resource of resources) {
          const ticket = dequeueWaiter(m, resource, project, task.id) ?? this.newTicket(m, resource, project, task, now)
          m.holders.push({ resource, project, task: task.id, worker: assignment.worker, acquiredAt: new Date(now).toISOString(), ticket })
          history(resource, `授予 ${project} ${task.id} 并派单`)
        }
        // 联合申请到此完成：之后再要互斥资源重新问
        const r = requests.find((x) => x.project === project && x.task === task.id && x.status === 'running')
        joint = r?.joint
        delete r?.joint
        return true
      })
      if (!ok) return false
      try {
        if (task.status === 'blocked') await ctx.board.updateTask(task.id, APP_EVENT_ACTOR, { status: 'todo', note: `已轮到使用${names}，自动解除挂起` })
        await ctx.board.dispatchTask(task.id, assignment.worker, `${assignment.text}，已取得${names}`)
      } catch (e) {
        console.error(`[互斥资源] 派单 ${project} ${task.id} → ${assignment.worker} 失败，退回占用：`, errMsg(e))
        await this.service.mutateMutex((m, _now, history, requests) => {
          const r = requests.find((x) => x.project === project && x.task === task.id && x.status === 'running')
          if (r && joint) r.joint = joint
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

  /** 持有独占、原地等着的任务：直接记为占用并通知它继续 */
  private async grantHeld(c: Candidate, worker: string): Promise<boolean> {
    const { ctx, task, resources } = c
    const project = ctx.cfg.slug
    const ok = await this.service.mutateMutex((m, now, history) => {
      if (resources.some((r) => !this.service.mutexDef(r) || mutexHolderOf(m, r) || !m.queue.some((w) => w.resource === r && w.project === project && w.task === task.id && w.held === worker))) return false
      for (const resource of resources) {
        dequeueWaiter(m, resource, project, task.id)
        m.holders.push({ resource, project, task: task.id, worker, acquiredAt: new Date(now).toISOString() })
        history(resource, `${project} ${task.id} 取得「${this.service.mutexDef(resource)?.name ?? resource}」（持有本机独占）`)
      }
      return true
    })
    if (!ok) return false
    for (const r of resources) {
      this.cleared.delete(r)
      const def = this.service.mutexDef(r)
      if (def) this.notify(ctx, worker, `mutex-held:${task.id}:${r}:${this.clock.now()}`, mutexHeldGrantedMessage(task.id, def))
    }
    await ctx.board.updateTask(task.id, APP_EVENT_ACTOR, { note: `已拿到${this.namesOf(resources)}，本机独占保留` }).catch((e: unknown) => console.error('[互斥资源] 写入进展失败：', errMsg(e)))
    return true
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
      if (t && !isTaskClosed(t)) await ctx.board.updateTask(h.task, APP_EVENT_ACTOR, { note: `项目停止，已自动释放「${name}」（${h.resource}）；继续时还要用请重新 resource_acquire` }).catch((e: unknown) => console.error('[互斥资源] 写入进展失败：', errMsg(e)))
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
      if (tell.worker && ctx) this.notify(ctx, h.worker, `mutex-remind:${h.resource}:${h.acquiredAt}`, mutexRemindMessage(h.task, def, used), 'reminder')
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

  private notify(ctx: ProjectContext, name: string, key: string, text: string, kind: MessageKind = 'notice'): void {
    this.h.deliver(ctx, name, key, text, kind)
  }

  /** 需要用户亲自处理的提示：项目开着时走统一告警出口，否则直接发系统通知 */
  private tellUser(project: string, session: string, label: string, detail: string): void {
    if (this.openProject(project)) this.h.reportWatchdog({ slug: project, session, label, detail, level: 'error' })
    else this.h.notifier.notify(project, { key: `mutex:${label}:${session}`, title: label, body: detail, ref: session })
  }
}
