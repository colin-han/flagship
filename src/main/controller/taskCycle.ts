import { isWorker } from '../../shared/roles'
import { isPhaseComplete, phaseProgress, sortPhases } from '../../shared/phases'
import { isProjectHibernated } from '../../shared/hibernate'
import { countTaskChanges, countUnfinished, DEFAULT_TASK_REVIEW_INTERVAL_MIN, reviewMessage, shouldReview } from '../project/taskReview'
import { formatWindow, inWindow } from '../../shared/schedule'
import { dispatchMessage, scheduleEndMessage, dispatchSignature, idleWorkers, pendingTasks, shouldDispatch } from '../project/dispatch'
import { REVIEW_CHECK_MS, SCHEDULE_GRACE_MS, SCHEDULER_CHECK_MS, APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

/** TaskCycleService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type TaskCycleServiceHost = Pick<AppController, 'autoRestartStale' | 'checkAutoFetch' | 'checkHibernate' | 'checkReleased' | 'contexts' | 'deps' | 'injectorFor' | 'reportWatchdog' | 'startReleasedChecks'>

/** task-manager 例行走查（TK-33）、执行时段、计划任务到期与派单检查 */
export class TaskCycleService {
  reviewTimer: ReturnType<typeof setInterval> | undefined
  /** 项目 → 上次走查（或开始跟踪）的时间与事件编号 */
  private readonly reviewState = new Map<string, { at: number; seq: number }>()
  private checkingReviews = false
  private readonly dispatchState = new Map<string, { signature: string; at: number; repeats: number }>()
  private checkingDispatch = false
  private checkingSchedules = false
  private checkingSchedulers = false
  schedulerTimer: ReturnType<typeof setInterval> | undefined
  /** 已通知窗口结束的任务（key = slug:任务号）：通知时刻与是否已告警 */
  private readonly scheduleState = new Map<string, { noticeAt: number; warned: boolean }>()

  private readonly h: TaskCycleServiceHost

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
      void this.checkDispatch()
      void this.checkPhases()
      void this.h.checkAutoFetch()
      void this.h.checkHibernate()
    }, REVIEW_CHECK_MS)
  }

  /**
   * 执行时段（TK-103）：窗口已结束但仍处于 in_progress 的任务 → 经注入队列让负责人 5 分钟内找安全停点并释放（app 会在下一个窗口再派）；
   * 通知 10 分钟后仍是 in_progress → 写一条告警并通知用户（不强制终止）。review 中的任务不处理（负责人可能正在等合并）。
   * 窗口开始时的派单由 checkDispatch 完成（pendingTasks 会把进入窗口的 todo 纳入待派集合，签名变化立即触发）。
   */
  async checkSchedules(now: number = Date.now()): Promise<void> {
    if (this.checkingSchedules) return
    this.checkingSchedules = true
    try {
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.scheduleOf(ctx, now)
        } catch (e) {
          console.error(`[执行时段] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingSchedules = false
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
        this.h.injectorFor(ctx, t.assignee).enqueueOnce(`schedule-end:${t.id}`, scheduleEndMessage(t.id, window))
        ctx.events
          .append({ actor: APP_EVENT_ACTOR, kind: 'task_updated', ref: t.id, text: `${t.id} 的执行时段已结束（${window}），已通知 ${t.assignee} 暂停并释放` })
          .catch((e: unknown) => console.error('[执行时段] 写入事件失败：', errMsg(e)))
      } else if (!st.warned && now - st.noticeAt >= SCHEDULE_GRACE_MS) {
        st.warned = true
        this.h.reportWatchdog({ slug, session: t.assignee, label: '执行时段已结束仍在执行', detail: `${t.id} 的执行时段（${window}）已结束超过 ${Math.round(SCHEDULE_GRACE_MS / 60_000)} 分钟，${t.assignee} 仍未释放任务；不会强制终止，请查看` })
      }
    }
    // 已释放 / 完成 / 又进入窗口的任务：清除记录（下个窗口结束时重新通知）。
    for (const key of [...this.scheduleState.keys()]) if (key.startsWith(`${slug}:`) && !live.has(key)) this.scheduleState.delete(key)
  }

  /**
   * 调度（TK-58）：存在闲置 worker 且有待认领任务时，向 task-manager 注入调度事件，由它按选卡提示词派单。
   * 状态（闲置名单 + 待认领集合）变化时立即注入（新任务、worker 变闲置、任务被打回 / 取消 / 解除指定都会改变它），
   * 不变则每 10 分钟兜底一次；task-manager 忙时排队，排队中的同类事件不重复。
   */
  async checkDispatch(now: number = Date.now()): Promise<void> {
    if (this.checkingDispatch) return
    this.checkingDispatch = true
    try {
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.dispatchOf(ctx, now)
        } catch (e) {
          console.error(`[调度] 项目 ${ctx.cfg.slug} 触发调度失败：`, errMsg(e))
        }
      }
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
    if (!active || active.completionNotifiedAt) return
    const tasks = await ctx.board.listTasks()
    if (!isPhaseComplete(active.id, tasks)) return
    const next = sortPhases(phases).find((p) => p.status === 'planned')
    const { finished: done, total } = phaseProgress(active.id, tasks)
    const body = [
      `阶段 **${active.id} ${active.title}** 下的 ${done}/${total} 个任务已全部结束。`,
      '',
      next ? `下一阶段：**${next.id} ${next.title}**。` : '当前没有后续的计划中阶段。',
      '',
      '请确认：',
      next ? `1. 开始下一阶段 ${next.id}（architect 会先写 ${active.id} 总结并同步 roadmap，再切换）` : '1. 结束本阶段（architect 写总结并同步 roadmap）',
      '2. 暂不切换，继续当前阶段'
    ].join('\n')
    const d = await ctx.board.createDiscussion({ title: `${active.id} 已完成，是否开始下一阶段？`, body, needsUser: true, createdBy: APP_EVENT_ACTOR })
    const architect = ctx.sessionNames.architect
    if (architect) await ctx.board.subscribe(d.id, architect)
    await ctx.board.updatePhase(active.id, APP_EVENT_ACTOR, { completionNotifiedAt: new Date().toISOString() })
    await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'question_to_user', ref: d.id, text: d.title })
  }

  private async dispatchOf(ctx: ProjectContext, now: number): Promise<void> {
    const name = ctx.sessionNames['task-manager']
    if (!name) return
    const tasks = await ctx.board.listTasks()
    const workers = ctx.cfg.sessions.filter(isWorker).map((s) => ({ name: ctx.sessionNames[s.role], taskFilter: s.taskFilter }))
    const idle = idleWorkers(workers, ctx.sessions.list(), tasks, this.h.autoRestartStale())
    const todos = pendingTasks(tasks, now, await ctx.board.listPhases())
    const signature = dispatchSignature(idle, todos)
    const last = this.dispatchState.get(ctx.cfg.slug)
    if (!shouldDispatch({ now, signature, last, idleCount: idle.length, todoCount: todos.length })) {
      // 没有可派的条件：清掉记录，之后条件再次出现时立即触发。
      if (idle.length === 0 || todos.length === 0) this.dispatchState.delete(ctx.cfg.slug)
      return
    }
    // 状态不变的兜底提醒按次数退避（TK-164）；签名一变重置
    const repeats = last && last.signature === signature ? last.repeats + 1 : 0
    this.dispatchState.set(ctx.cfg.slug, { signature, at: now, repeats })
    // 调度只通知 task-manager，不唤醒 worker：休眠的 worker 在被派单时才由 app 唤醒（TK-156）
    this.h.injectorFor(ctx, name).enqueueOnce('dispatch', dispatchMessage(idle, todos, repeats))
  }

  /**
   * 对正在使用的项目：到了走查间隔、期间看板有任务变化、且存在未完成任务时，
   * 向 task-manager 注入走查事件（它忙碌时排队到空闲再发），并在时间线记一条 task_review 事件。
   */
  async checkTaskReviews(now: number = Date.now()): Promise<void> {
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

  private async reviewTasksOf(ctx: ProjectContext, now: number, intervalMin: number): Promise<void> {
    // 项目已休眠：例行走查不唤醒任何会话（有新活动时由对应路径唤醒后再走查）
    if (isProjectHibernated(ctx.sessions.list())) return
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
    this.reviewState.set(ctx.cfg.slug, { at: now, seq: lastSeq })
    this.h.injectorFor(ctx, name).enqueueOnce('task-review', reviewMessage(changes))
    await ctx.events.append({
      actor: APP_EVENT_ACTOR,
      kind: 'task_review',
      ref: name,
      text: `已向 ${name} 发送例行走查（上次走查后看板有 ${changes} 处变化，${unfinished} 个未完成任务）`
    })
  }
}
