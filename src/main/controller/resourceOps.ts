import { isWorkingStatus } from '../../shared/sessionState'
import { switchOn } from '../../shared/roleSwitches'
import type { MessageKind } from '../project/delivery'
import { dependencyState, waitingFor, isTaskClosed, isTaskUnstarted, occupiesWorker } from '@flagship/board-core'
import { IPC_PUSH } from '../../shared/ipc'
import {
  availabilityOf,
  exclusiveClaim,
  exclusiveFree,
  formatHM,
  LOCAL_COMPUTE,
  isYieldReason,
  isLockLostReason,
  NOT_RUNNING_QUEUE_TEXT,
  onlyWaitsForRequest,
  pickHead,
  PROJECT_STOPPED_REASON,
  WINDOW_END_REASON,
  yieldReason,
  type ExclusiveRequest,
  type LockEffect,
  type AlwaysPreview,
  type RequestTaskState,
  type RequestTaskStates,
  type ResourceDef,
  type ResourcePendingCard,
  type ResourceSnapshot
} from '../../shared/resources'
import type { GrantEntry } from '../../shared/resourceGrants'
import type { Task } from '../../shared/types'
import { GrantBroker } from '../resources/grantBroker'
import { ResourceService } from '../resources/resourceService'
import { BoardStore } from '../store/boardStore'
import { EventLog } from '../store/eventLog'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import { mutexHolderOf } from '../../shared/mutexResources'
import { HANDOFF_GRACE_MS, MutexOps } from './mutexOps'
import { ConditionOps } from './conditionOps'
import { runningProject } from './projectRunning'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/** ResourceOps 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ResourceOpsHost = Pick<AppController, 'baseEnv' | 'checkDispatch' | 'contexts' | 'deps' | 'deliver' | 'notifier' | 'notifyAssigned' | 'reportWatchdog' | 'store' | 'taskCycle' | 'terminals' | 'wakeSession'>

/**
 * 中断后清空输入框（手工验证所得）：Claude Code 在一轮还没输出就被 Esc 打断时，会把原提示词放回输入框，
 * 之后注入的消息（粘贴 + 回车）会接在它后面一起提交。Ctrl+U 每次删到行首（多行草稿要多次），输入框为空时无副作用；
 * 与 Esc 之间要隔开，否则 Esc + 下一个字节会被解析成 Alt 组合键。
 */
export const INTERRUPT_CLEAR_DELAY_MS = 1_500
export const CLEAR_INPUT = '\x15'.repeat(20)

/** 已结束的任务状态：不能再申请独占 */

/** 会话当前一轮仍在运行（忙碌 / 等待确认） */


// ---------- 注入给会话的通知 ----------

/** 独占的结束时间；null = 没有结束时间（不写） */
const untilText = (until: number | null): string => (until === null ? '' : `，至 ${formatHM(until)}`)

/** 被挂起的独占任务什么时候继续 */
const resumeText = (def: ResourceDef): string => (availabilityOf(def) === 'never' ? '当前已禁止独占，解除后继续' : '等下一个可独占期继续')

export const yieldNoticeMessage = (taskId: string, def: ResourceDef, req: ExclusiveRequest, until: number | null, graceMin: number): string =>
  `${FLAGSHIP_EVENT} 资源让出：${def.name}将被独占（${req.project} ${req.task}${untilText(until)}）。你执行中的 ${taskId} 已被 app 挂起。` +
  `请在安全点停下：先关掉正在使用的互斥资源（如本地服务栈，app 会自动释放并在恢复后让你排最前），提交 WIP、停掉你自己启动的进程（压测、监视、长时间命令），用 task_update(id="${taskId}", note=…) 写明停在哪，然后结束本轮，不要再改代码。` +
  `${graceMin} 分钟后仍在运行的会话会被中断当前一轮（不结束进程，但你启动的子进程不会被停掉）。资源回到共享后任务自动回到 todo，优先派回你。`

export const reviewerYieldMessage = (def: ResourceDef, req: ExclusiveRequest, until: number | null, ids: readonly string[]): string =>
  `${FLAGSHIP_EVENT} 资源让出：${def.name}将被独占（${req.project} ${req.task}${untilText(until)}）。正在做的这一个合并可以做完（或 git merge --abort 并丢弃合并临时分支，让 worktree 恢复干净），然后结束本轮，不要再处理其他待合并任务` +
  `${ids.length > 0 ? `（${ids.join('、')} 已由 app 记为合并暂缓）` : ''}；资源回到共享后 app 会通知你继续。`

export const expiryWarnMessage = (taskId: string, def: ResourceDef, until: number): string =>
  `${FLAGSHIP_EVENT} 可独占期将于 ${formatHM(until)} 结束（${taskId} 持有${def.name}的独占锁）。不要再启动长时间运行的脚本，准备收尾，到点前提交 WIP；到期未完成的任务会被挂起，等下一个可独占期继续（优先派回你）。`

export const windowEndMessage = (taskId: string, def: ResourceDef): string =>
  `${FLAGSHIP_EVENT} ${def.name}的可独占期已结束，${taskId} 已被 app 挂起（${resumeText(def)}，优先派回你）。请立即提交 WIP、停掉你自己启动的进程，用 task_update 写明停在哪，然后结束本轮。`

export const pendingMissedMessage = (reqs: readonly ExclusiveRequest[]): string =>
  `${FLAGSHIP_EVENT} 独占申请 ${reqs.map((r) => `${r.id}（${r.task}）`).join('、')} 在可独占期结束时仍未获用户批准，已顺延到下一个可独占期；不再需要的请用 resource_cancel 撤回。`

export const taskSkippedMessage = (req: ExclusiveRequest, detail: string, windowEnd: number | null): string =>
  `${FLAGSHIP_EVENT} 独占申请 ${req.id}（${req.task}）对应的任务仍处于挂起（${detail}），${windowEnd === null ? '不会为它让出本机，解除挂起后自动排队执行' : '本可独占期不会为它让出本机，今晚未执行'}。` +
  `请解除挂起（task_update(status="todo")）或改用 waitFor.resources 等独占；不再需要独占的请用 resource_cancel 撤回申请。`

export const interruptedNote = (session: string, why: string): string => `${why}：app 中断了 ${session} 的当前一轮（等同于按 Esc，会话进程保留，可继续接收消息）`

/**
 * 资源与独占锁的控制器接线（TK-492）：
 * - 持有本机唯一的 ResourceService；
 * - 把锁状态机的副作用落到各项目（挂起 / 恢复任务、通知负责人、中断会话、恢复暂缓的合并与全量测试）；
 * - 统计共享持有者（仍在执行的共享任务、被让出但会话仍在运行的 worker、正在合并的 reviewer）。
 */
export class ResourceOps {
  readonly service: ResourceService
  /** 互斥资源（TK-544）：与独占锁共用锁文件，规则独立 */
  readonly mutex: MutexOps
  /** 条件资源（D-136）：按检查脚本挂起 / 恢复任务 */
  readonly condition: ConditionOps
  /** 发放前询问协调者（D-147）：调度方用 setArbiter 接入，要在 start 之前 */
  readonly grants: GrantBroker
  /** 让出时被挂起任务的会话（slug → 会话名）：这些会话停下前都算共享持有者 */
  private readonly yielders = new Map<string, Set<string>>()
  /** 正在交回独占的申请里，worker 收到通知后运行过的：停下就说明已收尾 */
  private readonly wrapping = new Set<string>()
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  /** app 启动恢复项目中：还没恢复的项目保持现状，不当作已停止 */
  private restoring = false
  /** start 的进度：项目停止 / 打开要等锁文件读完才能判断 */
  private starting: Promise<void> | undefined

  constructor(private readonly h: ResourceOpsHost) {
    const clock = h.deps.resourceClock
    this.setTimer = clock?.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref())
    const timing = { now: () => h.deps.now?.() ?? Date.now(), setTimer: this.setTimer, clearTimer: clock?.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>)) }
    this.grants = new GrantBroker({
      dataDir: h.deps.paths.dataDir,
      ...timing,
      enabled: () => h.deps.settings.coordinator === true && h.deps.settings.coordinatorResources === true,
      taskState: (project, task) => this.taskState(project, task),
      resourceFree: (id) => this.resourceFree(id),
      kick: () => {
        void this.service.tick().catch((e: unknown) => console.error('[资源] 重新评估独占申请失败：', errMsg(e)))
        void h.checkDispatch()
      },
      onUnanswered: (es) => this.onUnanswered(es),
      onChange: () => h.deps.host.broadcast(IPC_PUSH.resourceChanged, this.snapshot())
    })
    this.service = new ResourceService({
      dataDir: h.deps.paths.dataDir,
      ...timing,
      grants: this.grants,
      sharedHolders: () => this.sharedHolders(),
      taskStates: (rs) => this.taskStates(rs),
      handbackDone: (r) => this.handbackDone(r),
      apply: (e, def) => this.apply(e, def),
      onChange: () => h.deps.host.broadcast(IPC_PUSH.resourceChanged, this.snapshot()),
      onPending: (rs) => void this.onPending(rs),
      log: (m) => console.log(m)
    })
    this.condition = new ConditionOps(h, this.service, timing, () => h.deps.host.broadcast(IPC_PUSH.resourceChanged, this.snapshot()))
    this.mutex = new MutexOps(h, this.service, timing, (ctx, now) => h.taskCycle.planInputOf(ctx, now), (t) => this.condition.gate(t), (ctx, t) => this.condition.satisfied(ctx, t), this.grants, () => this.restoring)
  }

  start(): Promise<void> {
    this.starting = this.load()
    return this.starting
  }

  private async load(): Promise<void> {
    await this.grants.start()
    await this.service.start()
    if (this.service.mutexDefs().length > 0 || this.service.conditionDefs().length > 0) void this.h.checkDispatch() // 重启后按看板对账占用与队列、重新检查条件
  }

  dispose(): void {
    this.grants.dispose()
    this.mutex.dispose()
    this.condition.dispose()
    this.service.dispose()
  }

  snapshot(): ResourceSnapshot {
    const grants = this.grants.view()
    const snap = this.service.snapshot()
    const queued = [...snap.requests.filter((r) => r.status === 'approved' || r.status === 'suspended'), ...(snap.mutexes ?? []).flatMap((m) => m.queue)]
    const stopped = [...new Set(queued.map((x) => x.project))].filter((slug) => !runningProject(this.h.contexts, slug)).sort()
    return { ...snap, conditions: this.condition.views(), ...(grants.active || grants.log.length > 0 ? { grants } : {}), ...(stopped.length > 0 && !this.restoring ? { stopped } : {}) }
  }

  // ---------- 项目停止与重新运行（TK-745） ----------

  /** app 启动时要陆续恢复项目：在 {@link endRestore} 之前，没恢复上来的项目保持现状 */
  beginRestore(): void {
    this.restoring = true
  }

  /** 启动恢复结束：仍没有运行的项目按停止处理，交回它持有的独占 */
  async endRestore(): Promise<void> {
    this.restoring = false
    if (!(await this.loaded())) return
    await this.releaseStopped()
    await this.reevaluate()
  }

  /** 项目停止（上下文已停用）：交回它占着的资源；排队的位置和批准保留 */
  async projectStopped(ctx: ProjectContext): Promise<void> {
    await this.mutex.projectClosed(ctx).catch((e: unknown) => console.error('[互斥资源] 停止项目时释放失败：', errMsg(e)))
    if (!(await this.loaded())) return
    await this.releaseStopped(ctx)
    await this.reevaluate()
  }

  /** 项目重新运行：补上停着时错过的恢复，立即重新评估 */
  async projectOpened(ctx: ProjectContext): Promise<void> {
    if (!(await this.loaded())) return
    if (this.service.isShared()) {
      for (const t of await ctx.board.listTasks('blocked')) {
        if (!isYieldReason(t.blockedOn?.reason)) continue
        await this.resumeFromLock(ctx, t, '资源已回到共享状态，自动解除挂起（优先派回原负责人）').catch((e: unknown) => console.error(`[资源] 恢复 ${ctx.cfg.slug} ${t.id} 失败：`, errMsg(e)))
      }
    }
    await this.reevaluate()
  }

  /** 等 start 读完；没启动过（或启动失败）时不动锁状态 */
  private async loaded(): Promise<boolean> {
    if (!this.starting) return false
    return this.starting.then(() => true, () => false)
  }

  private async reevaluate(): Promise<void> {
    await this.service.tick()
    // 不等派单：停止项目时调用方占着窗口操作队列
    void this.h.checkDispatch().catch((e: unknown) => console.error('[资源] 重新派单失败：', errMsg(e)))
    this.h.deps.host.broadcast(IPC_PUSH.resourceChanged, this.snapshot())
  }

  /** 没有运行的项目持有的独占：退回队列，任务挂起；stopping = 正在停止的那个（没打开过的项目没有它的上下文） */
  private async releaseStopped(stopping?: ProjectContext): Promise<void> {
    for (const r of this.service.snapshot().requests) {
      if (r.status !== 'running' || runningProject(this.h.contexts, r.project)) continue
      await this.service.requeue(r.id, PROJECT_STOPPED_REASON)
      const board = stopping?.cfg.slug === r.project ? stopping.board : await this.boardOf(r.project)
      const t = await board?.getTask(r.task).catch(() => undefined)
      if (!board || !t || !(occupiesWorker(t) || t.status === 'todo')) continue
      await board
        .updateTask(t.id, APP_EVENT_ACTOR, { status: 'blocked', waitFor: { reason: `${PROJECT_STOPPED_REASON}：打开后继续排队（${r.id}）` }, note: `项目停止，已交回本机独占；${r.id} 保留排队，打开项目后继续，不用重新批准` })
        .catch((e: unknown) => console.error(`[资源] 挂起 ${r.project} ${r.task} 失败：`, errMsg(e)))
    }
  }

  private async boardOf(project: string): Promise<BoardStore | undefined> {
    const board = this.h.contexts.get(project)?.board
    if (board) return board
    if (!(await this.h.store.list()).some((p) => p.slug === project)) return undefined
    const dir = this.h.deps.paths.projectDir(project)
    return new BoardStore(dir, new EventLog(dir))
  }

  // ---------- 发放前询问（D-147） ----------

  /** 应用设置变了：「由协调者安排资源」可能开关了 */
  settingsChanged(): void {
    this.grants.settingsChanged()
    // 开关决定界面上显示什么：没有待定申请时发放方不会另行广播
    this.h.deps.host.broadcast(IPC_PUSH.resourceChanged, this.snapshot())
  }

  /** 用户点「现在就给」：跳过询问，不跳过硬条件；现在给不了就抛出原因 */
  async grantNow(key: string): Promise<void> {
    if (!this.grants.active) throw new Error('现在没有由协调者安排资源，申请会按现有规则自动发放')
    const project = key.startsWith('XR-') ? this.service.snapshot().requests.find((r) => r.id === key)?.project : key.split(':')[0]
    if (project !== undefined && !runningProject(this.h.contexts, project)) throw new Error(`现在还不能给：${project} ${NOT_RUNNING_QUEUE_TEXT}`)
    this.grants.allowByUser(key.startsWith('XR-') ? await this.service.grantableNow(key) : await this.mutex.grantableNow(key))
  }

  private async taskState(project: string, task: string): Promise<'open' | 'ended' | undefined> {
    const board = await this.boardOf(project)
    if (!board) return undefined
    const t = await board.getTask(task).catch(() => undefined)
    return t && (isTaskClosed(t) ? 'ended' : 'open')
  }

  private resourceFree(id: string): boolean | undefined {
    if (id === LOCAL_COMPUTE) return exclusiveFree(this.service.stateOf(), this.service.snapshot().requests)
    return this.service.mutexDef(id) && !mutexHolderOf(this.service.mutexLocks(), id)
  }

  private onUnanswered(entries: readonly GrantEntry[]): void {
    const first = entries[0]
    if (!first) return
    const names = (kind: GrantEntry['kind']): string => entries.filter((e) => e.kind === kind).map((e) => `${e.project} ${e.task}`).join('、')
    const exclusive = names('exclusive')
    const mutex = names('mutex')
    const detail = `协调者没有答复资源申请。${exclusive ? `${exclusive} 继续等独占，可以在资源面板点「现在就给」。` : ''}${mutex ? `${mutex} 等的互斥资源改为按先到先得发放。` : ''}`
    const label = '协调者没有答复资源申请'
    if (this.h.contexts.get(first.project)?.activated) this.h.reportWatchdog({ slug: first.project, session: first.task, label, detail, level: 'error' })
    else this.h.notifier.notify(first.project, { key: `grant:${first.key}:${first.version}`, title: label, body: detail, ref: first.task })
  }

  /** 确认卡内容：申请 + 当前各项目正在执行的任务数（批准后进入可独占期时会被挂起） */
  async pendingCard(requests: ExclusiveRequest[]): Promise<ResourcePendingCard> {
    const impact: ResourcePendingCard['impact'] = []
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      const running = (await ctx.board.listTasks('in_progress').catch(() => [])).filter((t) => !t.selfAssigned).length
      impact.push({ project: ctx.cfg.slug, running })
    }
    return { requests, impact }
  }

  /** 切到「随时」会立刻开始哪条申请、挂起几个任务（界面确认用）；不会立刻开始时 head 为 null */
  async previewAlways(): Promise<AlwaysPreview> {
    if (this.grants.active) return { head: null, suspended: 0 } // 要先等协调者决定
    const { requests } = this.service.snapshot()
    const queued = requests.filter((r) => r.status === 'approved' || r.status === 'suspended')
    const head = this.service.isShared() ? pickHead(queued, LOCAL_COMPUTE, this.h.deps.now?.() ?? Date.now(), await this.taskStates(queued)).head : undefined
    if (!head) return { head: null, suspended: 0 }
    let suspended = 0
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      const running = await ctx.board.listTasks('in_progress').catch((): Task[] => [])
      suspended += running.filter((t) => !t.selfAssigned && !(ctx.cfg.slug === head.project && t.id === head.task)).length
    }
    return { head: { id: head.id, project: head.project, task: head.task }, suspended }
  }

  /** 新的独占申请：推确认卡给所有窗口，并发系统通知（批准每次都要用户确认，不受免确认授权影响） */
  private async onPending(rs: ExclusiveRequest[]): Promise<void> {
    const first = rs[0]
    if (!first) return
    this.h.deps.host.broadcast(IPC_PUSH.resourcePending, await this.pendingCard(rs))
    const ctx = this.h.contexts.get(first.project)
    this.h.notifier.notify(first.project, {
      key: `resource:${first.batch}`,
      title: `${ctx?.cfg.name ?? first.project}：申请独占本机计算资源`,
      body: `${rs.map((r) => r.task).join('、')}；理由：${first.reason}`,
      ref: first.batch
    })
  }

  /** 待确认的申请（新窗口打开时取初值） */
  async pendingCards(): Promise<ResourcePendingCard[]> {
    const byBatch = new Map<string, ExclusiveRequest[]>()
    for (const r of this.service.snapshot().requests) if (r.status === 'pending') byBatch.set(r.batch, [...(byBatch.get(r.batch) ?? []), r])
    return Promise.all([...byBatch.values()].map((rs) => this.pendingCard(rs)))
  }

  /**
   * Architect 申请独占（resource_request / task_update 改为独占）：校验任务、把资源声明改为独占，再按顺序提交同一批申请。
   * 已结束的任务不能申请。
   */
  async requestFor(ctx: ProjectContext, tasks: string[], reason: string): Promise<ExclusiveRequest[]> {
    const ids = [...new Set(tasks)]
    await ctx.board.validateTaskIds(ids)
    for (const id of ids) {
      const t = await ctx.board.getTask(id)
      if (isTaskClosed(t)) throw new Error(`${id} 已结束（${t.status}），不能申请独占`)
    }
    for (const id of ids) {
      const t = await ctx.board.getTask(id)
      if (!exclusiveClaim(t.resources, LOCAL_COMPUTE)) await ctx.board.updateTask(id, APP_EVENT_ACTOR, { resources: [...(t.resources ?? []), { resource: LOCAL_COMPUTE, mode: 'exclusive' }] })
    }
    return this.service.request(ctx.cfg.slug, ids, reason)
  }

  /** 项目的任务有事件：结束 / 资源声明改回共享时结束或撤回它的独占申请 */
  async onTaskEvent(ctx: ProjectContext, taskId: string): Promise<void> {
    if (!this.service.activeRequestOf(ctx.cfg.slug, taskId)) return
    try {
      const t = await ctx.board.getTask(taskId)
      await this.service.taskChanged(ctx.cfg.slug, t)
    } catch (e) {
      console.error(`[资源] ${ctx.cfg.slug} ${taskId} 状态同步失败：`, errMsg(e))
    }
  }

  /**
   * 中断会话当前这一轮（等同于用户在终端里按 Esc），不结束 claude 进程（D-106 d2）。
   * 写进会话时间线，并以告警事件提示用户。会话自己启动的子进程不受影响。
   * 随后清空输入框（见 {@link CLEAR_INPUT}），避免被放回的原提示词与之后注入的消息拼在一起。
   */
  interruptSession(ctx: ProjectContext, name: string, why: string): void {
    this.h.terminals.writeOrQueue(name, '\x1b')
    this.setTimer(() => this.h.terminals.writeOrQueue(name, CLEAR_INPUT), INTERRUPT_CLEAR_DELAY_MS)
    ctx.events
      .append({ actor: APP_EVENT_ACTOR, kind: 'session_interrupted', ref: name, text: interruptedNote(name, why) })
      .catch((e: unknown) => console.error('[资源] 写入中断事件失败：', errMsg(e)))
    this.h.reportWatchdog({ slug: ctx.cfg.slug, session: name, label: '已中断会话当前一轮', detail: interruptedNote(name, why) })
  }

  private sessionRunning(ctx: ProjectContext, name: string): boolean {
    const st = ctx.sessions.list().find((r) => r.name === name)?.status
    return st !== undefined && isWorkingStatus(st)
  }

  /** 让出 / 独占的目标任务（项目 slug + 任务号），共享时 undefined。只有它不算共享持有者、不被让出 */
  private lockTarget(): { project: string; task: string } | undefined {
    const s = this.service.stateOf()
    const r = s.phase === 'shared' ? undefined : this.service.snapshot().requests.find((x) => x.id === s.request)
    return r ? { project: r.project, task: r.task } : undefined
  }

  /** 挂起任务等的资源此刻是否都拿得到（D-150：据此决定要不要请 Architect 核对剩下的原因） */
  resourcesReady(ctx: ProjectContext, t: Task): boolean {
    const granted = new Set(this.service.snapshot().requests.filter((r) => r.status === 'approved' || r.status === 'suspended' || r.status === 'running').map((r) => r.id))
    return this.condition.satisfied(ctx, t) && this.mutex.obtainable(ctx, t) && (t.blockedOn?.resources ?? []).every((id) => !id.startsWith('XR-') || granted.has(id))
  }

  /**
   * 授锁前检查申请对应的任务能否执行（TK-509）。项目没打开 / 任务读不到时不判断（按能执行处理）。
   * 挂起且只在等这个申请（waitFor.resources 含它，或没有话题、依赖已满足、自由文本原因里引用了它）= 能执行（授锁时自动解除挂起）。
   */
  private async taskStates(requests: readonly ExclusiveRequest[]): Promise<RequestTaskStates> {
    const out: Record<string, RequestTaskState> = {}
    for (const r of requests) {
      const ctx = runningProject(this.h.contexts, r.project)
      if (!ctx) {
        out[r.id] = { state: 'blocked', detail: NOT_RUNNING_QUEUE_TEXT, ...(this.restoring ? { checking: true as const } : { stopped: true as const }) }
        continue
      }
      const t = await ctx.board.getTask(r.task).catch(() => undefined)
      if (!t) continue
      if (isTaskClosed(t)) out[r.id] = { state: 'ended', taskStatus: t.status }
      else if (t.status === 'blocked') {
        const depsOk = dependencyState(t, await ctx.board.listTasks().catch((): Task[] => [])).satisfied
        if (isYieldReason(t.blockedOn?.reason) || isLockLostReason(t.blockedOn?.reason) || onlyWaitsForRequest(t, r.id, depsOk, this.condition.satisfied(ctx, t), this.mutex.obtainable(ctx, t))) continue
        const checking = this.mutex.free(r.project, t) && onlyWaitsForRequest(t, r.id, depsOk, this.condition.satisfied(ctx, t), true)
        out[r.id] = { state: 'blocked', detail: blockedDetail(t), ...(checking ? { checking } : {}) }
      } else if (t.status === 'todo' && !this.mutex.obtainable(ctx, t)) {
        out[r.id] = { state: 'blocked', detail: this.mutex.waitText(r.project, r.task) ?? '等互斥资源', ...(this.mutex.free(r.project, t) ? { checking: true } : {}) }
      }
    }
    return out
  }

  /** 独占目标任务还没派出、它要的互斥资源却被占用或报忙：独占退回队列（TK-592） */
  async handBackStalled(): Promise<void> {
    const s = this.service.stateOf()
    if (s.phase !== 'exclusive' || !s.request) return
    const r = this.service.snapshot().requests.find((x) => x.id === s.request)
    const ctx = r ? this.h.contexts.get(r.project) : undefined
    if (!r || !ctx) return
    const t = await ctx.board.getTask(r.task).catch(() => undefined)
    if (t?.status === 'todo' && !this.mutex.free(r.project, t)) await this.service.requeue(r.id, '独占期间互斥资源不可用')
  }

  /**
   * 交回独占前 worker 停下没有。通知刚发出时会话可能还闲着，没见它运行过的多等一会儿，免得它还没收尾就恢复其他任务。
   * 任务还没挂起时不算停下。
   */
  private async handbackDone(r: ExclusiveRequest): Promise<boolean> {
    const ctx = this.h.contexts.get(r.project)
    const { worker, at } = r.handback ?? {}
    if (!ctx?.activated) return true
    const status = (await ctx.board.getTask(r.task).catch(() => undefined))?.status
    if (status === 'in_progress' || status === 'todo') return false
    if (worker === undefined || at === undefined) return true
    if (this.sessionRunning(ctx, worker)) {
      this.wrapping.add(r.id)
      return false
    }
    return this.wrapping.has(r.id) || (this.h.deps.now?.() ?? Date.now()) >= Date.parse(at) + HANDOFF_GRACE_MS
  }

  /** 共享持有者数：执行中的共享任务、被让出但会话仍在运行的 worker、有待合并任务且正在运行的 reviewer */
  private async sharedHolders(): Promise<number> {
    const target = this.lockTarget()
    let n = 0
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      const slug = ctx.cfg.slug
      const tasks = await ctx.board.listTasks().catch((): Task[] => [])
      const busySessions = new Set<string>()
      for (const t of tasks) {
        if (t.status !== 'in_progress' || t.selfAssigned) continue
        if (target && target.project === slug && target.task === t.id) continue
        n += 1
        if (t.assignee) busySessions.add(t.assignee)
      }
      for (const name of this.yielders.get(slug) ?? []) {
        if (busySessions.has(name)) continue
        if (this.sessionRunning(ctx, name)) n += 1
        else this.yielders.get(slug)?.delete(name)
      }
      n += (ctx.appMerge.active ? 1 : 0) + (ctx.appMerge.verifying ? 1 : 0) + (ctx.fullTest.working ? 1 : 0) + (ctx.checkSetup.working ? 1 : 0)
      const reviewer = ctx.sessionNames.reviewer
      if (reviewer && tasks.some((t) => t.status === 'review') && this.sessionRunning(ctx, reviewer)) n += 1
    }
    return n
  }

  /**
   * 锁相关的挂起解除（独占结束 / 让出 / 授锁）：任务若还要互斥资源，先排到它们的队首（TK-593），
   * 进展写明还在等哪个，拿到后才派单。
   */
  private async resumeFromLock(ctx: ProjectContext, t: Task, note: string): Promise<void> {
    await this.mutex.reserve(ctx, t)
    const waiting = this.mutex.needNames(ctx.cfg.slug, t)
    await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { status: 'todo', refreshAffinity: true, note: `${note}${waiting ? `；还在等 ${waiting}，拿到后派单` : ''}` })
  }

  /** 资源通知：一次性的（让出、到期、顺延、缺席）用 reminder，重启后不补送（过时就没有意义，TK-735）；其余默认 notice */
  private notify(ctx: ProjectContext, name: string, key: string, text: string, kind: MessageKind = 'notice'): void {
    this.h.deliver(ctx, name, key, text, kind)
  }

  /** 执行锁状态机的副作用（不回调 ResourceService 的修改方法，避免与它的串行队列互等） */
  private async apply(e: LockEffect, def: ResourceDef): Promise<void> {
    const until = (): number | null => {
      const end = this.service.stateOf(e.resource).windowEnd
      return end === undefined ? null : Date.parse(end)
    }
    switch (e.kind) {
      case 'yieldStart':
        for (const ctx of this.h.contexts.values()) {
          if (!ctx.activated) continue
          const slug = ctx.cfg.slug
          for (const t of await ctx.board.listTasks('in_progress')) {
            if (t.selfAssigned || (slug === e.request.project && t.id === e.request.task)) continue
            const owner = t.assignee
            try {
              await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { status: 'blocked', waitFor: { reason: yieldReason(def, e.request) }, note: `${yieldReason(def, e.request)}；app 已挂起本任务并通知负责人在安全点停下，资源回到共享后自动回到 todo` })
            } catch (err) {
              console.error(`[资源] 挂起 ${slug} ${t.id} 失败：`, errMsg(err))
              continue
            }
            if (!owner) continue
            const set = this.yielders.get(slug) ?? new Set<string>()
            set.add(owner)
            this.yielders.set(slug, set)
            this.notify(ctx, owner, `resource-yield:${t.id}:${e.request.id}`, yieldNoticeMessage(t.id, def, e.request, until(), def.preemptGraceMin), 'reminder')
          }
          ctx.fullTest.yieldResource()
          ctx.checkSetup.yieldResource()
          if (switchOn(ctx.cfg, 'appMerge')) continue // app 自己看资源状态，回到共享后接着合并
          // 已交给 reviewer 的合并请求：记为合并暂缓（资源回到共享后由暂缓机制通知继续），并让 reviewer 做完手上这个就停
          const reviewIds = (await ctx.board.listTasks('review')).map((t) => t.id)
          const reviewer = ctx.sessionNames.reviewer
          const busy = this.service.busyText(e.resource) ?? '资源让出中'
          for (const id of reviewIds) ctx.mergeDefer.defer(id, 'resource', busy)
          if (reviewer && (reviewIds.length > 0 || this.sessionRunning(ctx, reviewer))) {
            this.notify(ctx, reviewer, `resource-yield:reviewer:${e.request.id}`, reviewerYieldMessage(def, e.request, until(), reviewIds), 'reminder')
          }
        }
        return
      case 'interruptShared':
        for (const ctx of this.h.contexts.values()) {
          if (!ctx.activated) continue
          ctx.appMerge.yieldResource()
          for (const name of this.yielders.get(ctx.cfg.slug) ?? []) {
            if (!this.sessionRunning(ctx, name)) continue
            this.interruptSession(ctx, name, `让出宽限（${def.preemptGraceMin} 分钟）已到，${def.name}将被独占`)
            const tasks = (await ctx.board.listTasks('blocked')).filter((t) => t.lastAssignee === name && isYieldReason(t.blockedOn?.reason))
            for (const t of tasks) await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { note: interruptedNote(name, '让出宽限已到') }).catch(() => undefined)
          }
        }
        return
      case 'grant': {
        const ctx = this.h.contexts.get(e.request.project)
        if (!ctx) {
          console.log(`[资源] 已授权独占给 ${e.request.project} ${e.request.task}，但该项目没有打开；打开后按普通规则派单`)
          return
        }
        const end = e.windowEnd === null ? '' : `，至 ${formatHM(e.windowEnd)}`
        const t = await ctx.board.getTask(e.request.task).catch(() => undefined)
        if (t && isTaskUnstarted(t)) {
          // 互斥资源刚被抢走 / 检查报忙：不能占着整机独占空等（TK-592）
          if (!this.mutex.free(e.request.project, t)) {
            await this.service.requeue(e.request.id, '授锁时互斥资源不可用')
            return
          }
        }
        if (t?.status === 'todo') await this.mutex.reserve(ctx, t)
        if (t?.status === 'blocked') {
          const depsOk = dependencyState(t, await ctx.board.listTasks().catch((): Task[] => [])).satisfied
          if (isLockLostReason(t.blockedOn?.reason) || isYieldReason(t.blockedOn?.reason)) {
            await this.resumeFromLock(ctx, t, `已取得${def.name}的独占锁（${e.request.id}${end}），解除挂起`)
          } else if (onlyWaitsForRequest(t, e.request.id, depsOk, this.condition.satisfied(ctx, t), true)) {
            await this.resumeFromLock(ctx, t, `独占已授权（${e.request.id}${end}），自动解除挂起`)
          }
        }
        await this.h.checkDispatch()
        return
      }
      case 'expiryWarn': {
        const ctx = this.h.contexts.get(e.request.project)
        const t = ctx ? await ctx.board.getTask(e.request.task).catch(() => undefined) : undefined
        if (ctx && t?.assignee) this.notify(ctx, t.assignee, `resource-expiry:${e.request.id}:${e.windowEnd}`, expiryWarnMessage(t.id, def, e.windowEnd), 'reminder')
        return
      }
      case 'handedBack': {
        this.wrapping.delete(e.request.id)
        const ctx = this.h.contexts.get(e.request.project)
        if (ctx?.activated && e.forced && e.worker && this.sessionRunning(ctx, e.worker)) {
          this.interruptSession(ctx, e.worker, `释放独占的宽限（${def.preemptGraceMin} 分钟）已到`)
          await ctx.board.updateTask(e.request.task, APP_EVENT_ACTOR, { note: interruptedNote(e.worker, '释放独占的宽限已到') })
        }
        return
      }
      case 'windowEnd': {
        const ctx = this.h.contexts.get(e.request.project)
        const t = ctx ? await ctx.board.getTask(e.request.task).catch(() => undefined) : undefined
        if (!ctx || !t || !occupiesWorker(t)) return
        const owner = t.assignee
        await ctx.board.updateTask(t.id, APP_EVENT_ACTOR, { status: 'blocked', waitFor: { reason: `${WINDOW_END_REASON}：${resumeText(def)}（${e.request.id}）` }, note: `${def.name}的可独占期已结束，任务挂起，${resumeText(def)}` })
        if (owner) {
          this.notify(ctx, owner, `resource-window-end:${e.request.id}:${Date.now()}`, windowEndMessage(t.id, def), 'reminder')
          if (this.sessionRunning(ctx, owner)) this.interruptSession(ctx, owner, `${def.name}的可独占期已结束`)
        }
        return
      }
      case 'release':
        this.yielders.clear()
        for (const ctx of this.h.contexts.values()) {
          if (!ctx.activated) continue
          ctx.appMerge.kick()
          for (const t of await ctx.board.listTasks('blocked')) {
            if (!isYieldReason(t.blockedOn?.reason)) continue
            await this.resumeFromLock(ctx, t, `${def.name}已回到共享状态，自动解除挂起（优先派回原负责人）`).catch((err: unknown) => console.error(`[资源] 恢复 ${ctx.cfg.slug} ${t.id} 失败：`, errMsg(err)))
          }
          void ctx.mergeDefer.tick().catch((err: unknown) => console.error('[资源] 恢复暂缓的合并失败：', errMsg(err)))
          void ctx.checkSetup.tick().catch((err: unknown) => console.error('[资源] 恢复试跑失败：', errMsg(err)))
          void ctx.fullTest.tick().catch((err: unknown) => console.error('[资源] 恢复全量测试失败：', errMsg(err)))
        }
        await this.h.checkDispatch()
        return
      case 'requestEnded':
        return // 申请已由状态机收尾并写入历史，没有需要落到项目的动作
      case 'taskSkipped': {
        const ctx = this.h.contexts.get(e.request.project)
        const a = ctx?.sessionNames.architect
        if (ctx && a) this.notify(ctx, a, `resource-skipped:${e.request.id}:${e.windowEnd}`, taskSkippedMessage(e.request, e.detail, e.windowEnd), 'reminder')
        return
      }
      case 'pendingMissed': {
        const byProject = new Map<string, ExclusiveRequest[]>()
        for (const r of e.requests) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r])
        for (const [slug, reqs] of byProject) {
          const ctx = this.h.contexts.get(slug)
          const a = ctx?.sessionNames.architect
          if (ctx && a) this.notify(ctx, a, `resource-missed:${reqs.map((r) => r.id).join(',')}:${Date.now()}`, pendingMissedMessage(reqs), 'reminder')
        }
        return
      }
    }
  }
}

/** 挂起原因摘要（通知 Architect 用） */
function blockedDetail(t: Task): string {
  const w = waitingFor(t)
  return [w.tasks.length ? `等任务 ${w.tasks.join('、')}` : '', w.discussions.length ? `等话题 ${w.discussions.join('、')}` : '', w.reason ?? ''].filter(Boolean).join('；') || '无原因'
}
