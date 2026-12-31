import { isFreeStatus } from '../../shared/sessionState'
import { IPC_PUSH } from '../../shared/ipc'
import { isWorker } from '../../shared/roles'
import { isPhaseComplete, phaseProgress, phaseSummaryStats, sortPhases } from '@flagship/board-core'
import { autoAdvanceMessage } from '../../shared/phases'
import { isProjectHibernated } from '../../shared/hibernate'
import { countTaskChanges, countUnfinished, DEFAULT_TASK_REVIEW_INTERVAL_MIN, reviewMessage, shouldReview } from '../project/taskReview'
import { DependencyNotices, dependencyMessage, findDependencyIssues } from '../project/dependencyCheck'
import { switchOn } from '../../shared/roleSwitches'
import { formatWindow, inWindow } from '../../shared/schedule'
import { DISPATCH_CONFIRM_MS, scheduleEndMessage, UNAVAILABLE_MS } from '../project/dispatch'
import { dispatchWaitsOf, planDispatch, unitPriceUsd, workerModel, workerTier, type DispatchInput, type DispatchPlan } from '../../shared/dispatchRules'
import type { DispatchWait } from '../../shared/taskWait'
import { modelPriceForDispatch } from '../cost/pricing'
import { customProfiles } from '../session/modelProvider'
import { REVIEW_CHECK_MS, SCHEDULE_GRACE_MS, SCHEDULER_CHECK_MS, APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'
import { planReasonChecks, REASON_ASKED } from '../project/reasonChecks'

/** TaskCycleService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type TaskCycleServiceHost = Pick<AppController, 'autoRestartStale' | 'checkAutoFetch' | 'checkHibernate' | 'checkReleased' | 'contexts' | 'deps' | 'deliver' | 'notifyAssigned' | 'overview' | 'quota' | 'reportWatchdog' | 'resources' | 'sleeps' | 'startReleasedChecks' | 'wakeSession' | 'workers'>

/** task-manager 例行走查（TK-33）、每天时段、计划任务到期与派单检查 */
export class TaskCycleService {
  reviewTimer: ReturnType<typeof setInterval> | undefined
  /** 项目 → 上次走查（或开始跟踪）的时间与事件编号 */
  /**
   * 每个项目的走查状态：at = 上次走查（或开始跟踪）时间，用于间隔判断；
   * lastReviewAt = 上次真正发出走查事件的时间，仅此时才有（app 重启后的第一次走查没有，不带时间）。
   */
  private readonly reviewState = new Map<string, { at: number; seq: number; lastReviewAt?: number }>()
  private checkingReviews = false
  private checkingDispatch = false
  /** 派单检查进行中又收到触发：当前轮结束后再跑一轮 */
  private dispatchAgain = false
  /** 被收回过任务的 worker（key = slug:会话名）→ 暂不可用到何时（ms） */
  private readonly unavailable = new Map<string, number>()
  /** worker 变为空闲的时间（key = slug:会话名）：派单时空闲最久的优先 */
  private readonly idleSince = new Map<string, number>()
  /** 项目 → 最近一轮的等待原因（任务号 → 原因），供界面显示 */
  readonly waits = new Map<string, Record<string, DispatchWait>>()

  /** 全部项目当前的等待原因（slug → 任务号 → 原因），给新打开的窗口取初值（D-32） */
  allWaits(): Record<string, Record<string, DispatchWait>> {
    return Object.fromEntries(this.waits)
  }
  private checkingSchedules = false
  private checkingSchedulers = false
  schedulerTimer: ReturnType<typeof setInterval> | undefined
  /** 已通知窗口结束的任务（key = slug:任务号）：通知时刻与是否已告警 */
  private readonly scheduleState = new Map<string, { noticeAt: number; warned: boolean }>()

  private readonly h: TaskCycleServiceHost

  /** 当前时间：测试可经 deps.now 注入，生产为 Date.now（TK-234） */
  private now(): number {
    return this.h.deps.now?.() ?? Date.now()
  }

  constructor(h: TaskCycleServiceHost) {
    this.h = h
  }

  /** 开始定期检查是否该让 task-manager 走查未完成任务。 */
  startTaskReviews(): void {
    // 发布判定：与 Git 段刷新同频（约 15 秒），只检查 merged 任务，开销小。
    this.h.startReleasedChecks()
    this.reviewTimer ??= setInterval(() => {
      void this.checkTaskReviews()
      void this.checkSchedules()
      void this.checkReasons()
      void this.checkDispatch()
      void this.checkPhases()
      // 全量测试：每晚到点、等待的原因解除
      for (const ctx of this.h.contexts.values()) if (ctx.activated) void ctx.checkSetup.tick().catch((e: unknown) => console.error(`[合并检查] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e)))
      for (const ctx of this.h.contexts.values()) if (ctx.activated) void ctx.fullTest.tick().catch((e: unknown) => console.error(`[全量测试] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e)))
      void this.h.checkAutoFetch()
      void this.h.checkHibernate()
      void this.h.workers.enforceAllDisabled()
      // 资源锁（TK-492）：让出中要按持有者是否已停下推进；其余时刻由锁管理器自己的定时器推进
      if (!this.h.resources.service.isShared()) void this.h.resources.service.tick()
    }, REVIEW_CHECK_MS)
  }

  /**
   * 每天时段（TK-103）：窗口已结束但仍处于 in_progress 的任务 → 经注入队列让负责人 5 分钟内找安全停点并释放（app 会在下一个窗口再派）；
   * 通知 10 分钟后仍是 in_progress → 写一条告警并通知用户（不强制终止）。review 中的任务不处理（负责人可能正在等合并）。
   * 窗口开始时的派单由 checkDispatch 完成（pendingTasks 会把进入窗口的 todo 纳入待派集合，签名变化立即触发）。
   */
  async checkSchedules(now: number = this.now()): Promise<void> {
    if (this.checkingSchedules) return
    this.checkingSchedules = true
    try {
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.scheduleOf(ctx, now)
        } catch (e) {
          console.error(`[每天时段] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingSchedules = false
    }
  }

  /** 写着「还要等的事」的挂起：其他条件满足、或 3 天没变化时请 Architect 核对（D-150） */
  async checkReasons(now: number = this.now()): Promise<void> {
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      try {
        const tasks = await ctx.board.listTasks()
        if (!tasks.some((t) => t.status === 'blocked' && t.blockedOn?.reason)) continue
        const due = planReasonChecks(tasks, await ctx.board.listDiscussions(), now, (t) => this.h.resources.resourcesReady(ctx, t))
        for (const { task, why } of due) {
          // 负责人刚挂起时发过的通知还没处理：处理完再说
          if (await ctx.architectWaits.open(task.id)) continue
          await ctx.architectWaits.review(task, why)
          await ctx.board.markReasonChecked(task.id, new Date(now).toISOString(), why === 'satisfied' ? REASON_ASKED : undefined)
        }
      } catch (e) {
        console.error(`[挂起核对] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
      }
    }
  }

  /** 开始定期检查到期的计划任务（scheduler）；第一次检查就处理 app 关闭期间错过的触发（只补一次）。 */
  startSchedulers(): void {
    if (this.schedulerTimer) return
    this.schedulerTimer = setInterval(() => void this.checkSchedulers(), SCHEDULER_CHECK_MS)
    void this.checkSchedulers()
  }

  /** 检查并触发到期的计划任务；有新任务生成时立即检查派单。 */
  async checkSchedulers(): Promise<void> {
    if (this.checkingSchedulers) return
    this.checkingSchedulers = true
    try {
      let created = false
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          const fired = await ctx.schedulers.tick()
          if (fired.some((f) => f.result.task)) created = true
        } catch (e) {
          console.error(`[计划任务] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
        }
      }
      if (created) await this.checkDispatch()
    } finally {
      this.checkingSchedulers = false
    }
  }

  private async scheduleOf(ctx: ProjectContext, now: number): Promise<void> {
    const slug = ctx.cfg.slug
    const tasks = await ctx.board.listTasks()
    const live = new Set<string>()
    for (const t of tasks) {
      if (!t.schedule || t.status !== 'in_progress' || !t.assignee || inWindow(t.schedule, now)) continue
      const key = `${slug}:${t.id}`
      live.add(key)
      const window = `${formatWindow(t.schedule)}${t.schedule.tz ? ` ${t.schedule.tz}` : ''}`
      const st = this.scheduleState.get(key)
      if (!st) {
        this.scheduleState.set(key, { noticeAt: now, warned: false })
        this.h.deliver(ctx, t.assignee, `schedule-end:${t.id}`, scheduleEndMessage(t.id, window), 'reminder')
        ctx.events
          .append({ actor: APP_EVENT_ACTOR, kind: 'task_updated', ref: t.id, text: `${t.id} 的每天时段已结束（${window}），已通知 ${t.assignee} 暂停并释放` })
          .catch((e: unknown) => console.error('[每天时段] 写入事件失败：', errMsg(e)))
      } else if (!st.warned && now - st.noticeAt >= SCHEDULE_GRACE_MS) {
        st.warned = true
        this.h.reportWatchdog({ slug, session: t.assignee, label: '每天时段已结束仍在执行', detail: `${t.id} 的每天时段（${window}）已结束超过 ${Math.round(SCHEDULE_GRACE_MS / 60_000)} 分钟，${t.assignee} 仍未释放任务；不会强制终止，请查看` })
      }
    }
    // 已释放 / 完成 / 又进入窗口的任务：清除记录（下个窗口结束时重新通知）。
    for (const key of [...this.scheduleState.keys()]) if (key.startsWith(`${slug}:`) && !live.has(key)) this.scheduleState.delete(key)
  }

  /**
   * 派单（D-32）：app 按规则直接派单，不再经 task-manager。触发：状态变化 / worker 空闲 / 上下线（调用方），以及定时兜底。
   * 每轮先收回超时未确认的派单，再按计划派发；没有可派的任务时静默。检查进行中又被触发的，当前轮结束后再跑一轮。
   */
  async checkDispatch(now: number = this.now()): Promise<void> {
    if (this.checkingDispatch) {
      this.dispatchAgain = true
      return
    }
    this.checkingDispatch = true
    try {
      do {
        this.dispatchAgain = false
        // 条件资源（D-136）：先按最近的检查结果挂起 / 恢复任务
        await this.h.resources.condition.pass().catch((e: unknown) => console.error('[条件资源] 对账失败：', errMsg(e)))
        // 互斥资源跨项目排队（TK-544）：先授予并派出排到的任务，再逐项目做普通派单
        await this.h.resources.mutex.dispatchPass().catch((e: unknown) => console.error('[互斥资源] 授予检查失败：', errMsg(e)))
        await this.h.resources.handBackStalled().catch((e: unknown) => console.error('[资源] 独占退回失败：', errMsg(e)))
        for (const ctx of this.h.contexts.values()) {
          if (!ctx.activated) continue
          try {
            await this.dispatchOf(ctx, now)
          } catch (e) {
            console.error(`[调度] 项目 ${ctx.cfg.slug} 派单失败：`, errMsg(e))
          }
        }
      } while (this.dispatchAgain)
    } finally {
      this.checkingDispatch = false
    }
  }

  /**
   * 阶段完成检测（TK-182）：当前 active 阶段下的任务（仅显式归属该阶段的）全部结束 → 建一条等待用户的讨论
   * 「P-n 已完成，是否开始下一阶段」，由 architect 在用户确认后收尾；completionNotifiedAt 防止重复通知。
   */
  private checkingPhases = false
  async checkPhases(): Promise<void> {
    if (this.checkingPhases) return
    this.checkingPhases = true
    try {
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.notifyPhaseComplete(ctx)
        } catch (e) {
          console.error(`[阶段] 项目 ${ctx.cfg.slug} 完成检测失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingPhases = false
    }
  }

  private async notifyPhaseComplete(ctx: ProjectContext): Promise<void> {
    const phases = await ctx.board.listPhases()
    const active = phases.find((p) => p.status === 'active')
    if (!active) return
    const tasks = await ctx.board.listTasks()
    if (active.completionNotifiedAt) {
      // autoAdvance 阶段核对后 architect 发现未达标、在本阶段补了新任务（TK-237）：阶段又有未结束的任务，
      // 清掉"已通知"标记，等这些任务全部结束后再次注入核对事件（开关关闭的阶段保持只通知一次）
      if (active.autoAdvance && !isPhaseComplete(active.id, tasks)) await ctx.board.updatePhase(active.id, APP_EVENT_ACTOR, { completionNotifiedAt: null })
      return
    }
    if (!isPhaseComplete(active.id, tasks)) return
    // 先通过一次全量测试（没有就排上），通过后的下一轮检测再通知
    if ((await ctx.fullTest.phaseBlock(active.id)) !== undefined) return
    const next = sortPhases(phases).find((p) => p.status === 'planned')
    const { finished: done, total } = phaseProgress(active.id, tasks)
    if (active.autoAdvance) {
      // 开启了"完成后自动进入下一阶段"：不建讨论，交给 architect 核对退出标准（达标才切换，否则由 architect 询问用户）
      const architect = ctx.sessionNames.architect
      if (!architect) return
      this.h.deliver(ctx, architect, `phase-auto:${active.id}`, autoAdvanceMessage(active, next, phaseSummaryStats(active.id, tasks)), 'notice')
      await ctx.board.updatePhase(active.id, APP_EVENT_ACTOR, { completionNotifiedAt: new Date().toISOString() })
      await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'phase_updated', ref: active.id, text: `${active.id} 任务已全部结束（${done}/${total}）：已开启自动进入下一阶段，已通知 architect 核对退出标准` })
      return
    }
    const body = [
      `阶段 **${active.id} ${active.title}** 下的 ${done}/${total} 个任务已全部结束。`,
      '',
      next ? `下一阶段：**${next.id} ${next.title}**。` : '当前没有后续的计划中阶段。',
      '',
      '请确认：',
      next ? `1. 开始下一阶段 ${next.id}（architect 会先写 ${active.id} 总结并同步 roadmap，再切换）` : '1. 结束本阶段（architect 写总结并同步 roadmap）',
      '2. 暂不切换，继续当前阶段'
    ].join('\n')
    const d = await ctx.board.createDiscussion({ title: `${active.id} 已完成，是否开始下一阶段？`, body, needsUser: true, createdBy: APP_EVENT_ACTOR, quick: true })
    const architect = ctx.sessionNames.architect
    if (architect) await ctx.board.subscribe(d.id, architect)
    await ctx.board.updatePhase(active.id, APP_EVENT_ACTOR, { completionNotifiedAt: new Date().toISOString() })
    await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'question_to_user', ref: d.id, text: d.title })
  }

  private async dispatchOf(ctx: ProjectContext, now: number): Promise<void> {
    const slug = ctx.cfg.slug
    const key = (name: string): string => `${slug}:${name}`
    // 1. 收回超时未确认的派单（2 分钟没确认 / 没开始执行）：任务回 todo，worker 暂标不可用并尝试拉起
    for (const t of await ctx.board.listTasks('in_progress')) {
      if (!t.dispatchedAt || t.confirmedAt || !t.assignee || this.h.sleeps.awake(Date.parse(t.dispatchedAt), now) < DISPATCH_CONFIRM_MS) continue
      const worker = t.assignee
      if (await ctx.board.revokeDispatch(t.id, `${worker} 在 ${Math.round(DISPATCH_CONFIRM_MS / 60_000)} 分钟内没有确认（唤醒失败或会话无响应），已收回并改派`)) {
        this.unavailable.set(key(worker), now + UNAVAILABLE_MS)
        this.h.wakeSession(ctx, worker) // 离线 / 休眠的会话交给拉起机制（TK-193）
      }
    }
    // 2. 规则计划：需要互斥资源的任务已在 dispatchPass 里派过，这里只给出它们的等待原因
    const input = await this.planInputOf(ctx, now)
    const plan = await this.planWithMains(ctx, { ...input, resourceGate: (t) => this.h.resources.service.gate(slug, t) ?? this.h.resources.condition.gate(t) ?? this.h.resources.mutex.gate(slug, t) })
    const prevWaits = JSON.stringify(this.waits.get(slug) ?? {})
    const waits = dispatchWaitsOf(plan)
    this.waits.set(slug, waits)
    if (JSON.stringify(waits) !== prevWaits) {
      this.h.deps.host.broadcast(IPC_PUSH.dispatchWaits, { slug, waits })
      this.h.overview.changed()
    }
    // 3. 派发：app 代 worker 认领，休眠的先唤醒；没有可派任务时静默（board.dispatchTask 自带时间线事件）
    for (const a of plan.assignments) {
      try {
        await ctx.board.dispatchTask(a.taskId, a.worker, a.text)
        this.idleSince.delete(key(a.worker))
        this.h.notifyAssigned(ctx, a.taskId, a.worker)
      } catch (e) {
        console.error(`[调度] 派发 ${a.taskId} → ${a.worker} 失败：`, errMsg(e))
      }
    }
  }

  /**
   * 子任务与父任务验收：派出前父任务分支要先同步主工作分支（docs/requirements/subtasks.md）。
   * 正在同步时给它留着 worker，同步完马上派；短时间内同步不了的，worker 先去做别的。
   */
  private async planWithMains(ctx: ProjectContext, input: DispatchInput): Promise<DispatchPlan> {
    await ctx.mainTasks.check()
    const skipped = new Map<string, string>()
    const passed = new Set<string>()
    for (;;) {
      const plan = planDispatch({ ...input, resourceGate: (t) => skipped.get(t.id) ?? input.resourceGate?.(t) })
      const held = new Map<string, string>()
      const before = skipped.size
      for (const { taskId } of plan.assignments) {
        if (passed.has(taskId)) continue
        const hold = await ctx.mainTasks.gate({ id: taskId })
        if (!hold) passed.add(taskId)
        else if (hold.skip) skipped.set(taskId, hold.reason)
        else held.set(taskId, hold.reason)
      }
      if (skipped.size > before) continue
      return { ...plan, assignments: plan.assignments.filter((a) => !held.has(a.taskId)), waits: { ...plan.waits, ...Object.fromEntries(held) } }
    }
  }

  /** 一轮派单计划的输入（不含资源门槛）；互斥资源的授予用它模拟「现在能不能派出去」 */
  async planInputOf(ctx: ProjectContext, now: number): Promise<DispatchInput> {
    const key = (name: string): string => `${ctx.cfg.slug}:${name}`
    const tasks = await ctx.board.listTasks()
    const phases = await ctx.board.listPhases()
    const runtimes = ctx.sessions.list()
    const autoRestart = this.h.autoRestartStale()
    // 同档内按模型单价挑便宜的（TK-263）：别名经 profile 映射成实际模型，再查价格表（设置里的 costPrices 优先）
    const unitPrice = (s: { model: string; modelProvider: string }): number | undefined => unitPriceUsd(modelPriceForDispatch(workerModel(s, customProfiles()[s.modelProvider]?.set), this.h.deps.settings.costPrices))
    const workers = ctx.cfg.sessions.filter(isWorker).map((s) => {
      const name = ctx.sessionNames[s.role]
      const rt = runtimes.find((r) => r.name === name)
      const status = rt?.status ?? 'offline'
      const until = this.unavailable.get(key(name))
      if (until !== undefined && until <= now) this.unavailable.delete(key(name))
      if (status !== undefined && isFreeStatus(status)) {
        if (!this.idleSince.has(key(name))) this.idleSince.set(key(name), now)
      } else this.idleSince.delete(key(name))
      return {
        name,
        tier: workerTier(s, customProfiles()[s.modelProvider]?.set),
        ...(unitPrice(s) === undefined ? {} : { unitPrice: unitPrice(s) as number }),
        status,
        stale: autoRestart && rt?.promptStale === true,
        disabled: s.disabled !== undefined,
        ...(this.h.quota.waitText(ctx, s.role, now) ? { limited: this.h.quota.waitText(ctx, s.role, now) as string } : {}),
        unavailable: until !== undefined && until > now,
        idleSince: this.idleSince.get(key(name))
      }
    })
    return { now, tasks, phases, workers, maxConcurrent: this.h.deps.settings.dispatch?.maxConcurrent, mode: this.h.deps.settings.runMode }
  }

  /**
   * 对正在使用的项目：到了走查间隔、期间看板有任务变化、且存在未完成任务时，
   * 向 task-manager 注入走查事件（它忙碌时排队到空闲再发），并在时间线记一条 task_review 事件。
   */
  async checkTaskReviews(now: number = this.now()): Promise<void> {
    if (this.checkingReviews) return
    this.checkingReviews = true
    try {
      const intervalMin = this.h.deps.settings.taskReviewIntervalMin ?? DEFAULT_TASK_REVIEW_INTERVAL_MIN
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.reviewTasksOf(ctx, now, intervalMin)
        } catch (e) {
          console.error(`[走查] 项目 ${ctx.cfg.slug} 触发走查失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingReviews = false
    }
  }

  /** 依赖检查（TK-555）：打开「消息直达 Architect」后代替例行走查；发现新问题才通知 architect。 */
  private async checkDependencies(ctx: ProjectContext): Promise<void> {
    const architect = ctx.sessionNames['architect']
    if (architect === undefined) return
    const issues = await new DependencyNotices(ctx.dir).takeNew(findDependencyIssues(await ctx.board.listTasks()))
    if (issues.length === 0) return
    this.h.deliver(ctx, architect, `dependency:${issues.map((i) => i.key).join('|')}`, dependencyMessage(issues), 'notice')
    await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'task_review', ref: architect, text: `依赖检查发现 ${issues.length} 个问题，已通知 ${architect}：${issues.map((i) => i.text).join('；')}` })
  }

  private async reviewTasksOf(ctx: ProjectContext, now: number, intervalMin: number): Promise<void> {
    // 项目已休眠：例行走查不唤醒任何会话（有新活动时由对应路径唤醒后再走查）
    if (isProjectHibernated(ctx.sessions.list())) return
    if (switchOn(ctx.cfg, 'directToArchitect')) {
      this.reviewState.delete(ctx.cfg.slug) // 关掉开关后重新计时，不为期间的变化补一次走查
      return this.checkDependencies(ctx)
    }
    const name = ctx.sessionNames['task-manager']
    const events = await ctx.events.list()
    const lastSeq = events.at(-1)?.seq ?? 0
    const state = this.reviewState.get(ctx.cfg.slug)
    if (!state) {
      // 第一次看到该项目：从现在开始计时与计数，不为历史变化触发走查。
      this.reviewState.set(ctx.cfg.slug, { at: now, seq: lastSeq })
      return
    }
    if (!name) return
    const changes = countTaskChanges(events, state.seq)
    const unfinished = countUnfinished(await ctx.board.listTasks(), await ctx.board.listPhases())
    if (!shouldReview({ now, lastAt: state.at, intervalMin, changes, unfinished, hasTaskManager: true })) return
    this.reviewState.set(ctx.cfg.slug, { at: now, seq: lastSeq, lastReviewAt: now })
    this.h.deliver(ctx, name, 'task-review', reviewMessage(changes, state.lastReviewAt), 'reminder')
    await ctx.events.append({
      actor: APP_EVENT_ACTOR,
      kind: 'task_review',
      ref: name,
      text: `已向 ${name} 发送例行走查（上次走查后看板有 ${changes} 处变化，${unfinished} 个未完成任务）`
    })
  }
}
