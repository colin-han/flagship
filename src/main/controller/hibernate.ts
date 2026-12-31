import { hibernateEnabled, hibernateIdleMin } from '../../shared/hibernate'
import { hibernateBlockers } from '../project/hibernate'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'
import type { WindowId } from './types'
import { isDisabledNow, PREWAKE_IGNORE_MS, PREWAKE_ROLES, PREWAKE_THROTTLE_MS } from '../project/prewake'

/** HibernateService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type HibernateServiceHost = Pick<AppController, 'contexts' | 'injection' | 'interventions' | 'ptyHub' | 'quota' | 'releaser' | 'requireBound' | 'selfProject' | 'updater'>

/** 项目空闲自动休眠（TK-133） */
export class HibernateService {
  /** 各项目开始连续满足"空闲"条件的时间（TK-133）；条件被打破时移除 */
  private readonly hibernateIdleSince = new Map<string, number>()
  private checkingHibernate = false
  /** 各项目上次「开始输入预唤醒」的时间（节流，TK-295） */
  private readonly lastPreWake = new Map<string, number>()
  /** 各项目被预唤醒的会话角色 → 唤醒时间：预唤醒的启动过程不算「有活」，不延长空闲计时（TK-295） */
  private readonly preWoken = new Map<string, Map<string, number>>()
  /** 各项目用户最近一次在主入口发消息的时间（TK-353）：发消息要重置空闲计时，避免预唤醒的 triage 一就绪就被休眠、消息丢失 */
  private readonly lastUserMessage = new Map<string, number>()
  /** 各项目用户消息计数（TK-406）：清扫开始时记下，逐个休眠前比对——不依赖时钟，注入时钟的测试与真实运行同样有效 */
  private readonly userMessageSeq = new Map<string, number>()

  private readonly h: HibernateServiceHost

  constructor(h: HibernateServiceHost) {
    this.h = h
  }

  /** 用户在主入口发了一条消息（TK-353）：记下时间并打断空闲计时（下一次检查从头计 idleMin）。 */
  noteUserMessage(slug: string, now: number = Date.now()): void {
    this.lastUserMessage.set(slug, now)
    this.userMessageSeq.set(slug, (this.userMessageSeq.get(slug) ?? 0) + 1)
    this.hibernateIdleSince.delete(slug)
  }

  /** 每分钟检查：全部"没活"条件连续满足 idleMin 分钟 → 停止所有空闲会话并标记休眠（唤醒走既有路径）。 */
  async checkHibernate(now: number = Date.now()): Promise<void> {
    if (this.checkingHibernate) return
    this.checkingHibernate = true
    try {
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          await this.hibernateIfIdle(ctx, now)
        } catch (e) {
          console.error(`[休眠] 项目 ${ctx.cfg.slug} 判定失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingHibernate = false
    }
  }

  private async hibernateIfIdle(ctx: ProjectContext, now: number): Promise<void> {
    const slug = ctx.cfg.slug
    // 判定开始时的用户消息计数：后面有多次 await（读看板、逐个休眠），期间用户发了消息就要中止（TK-406）
    const seq0 = this.userMessageSeq.get(slug) ?? 0
    if (!hibernateEnabled(ctx.cfg.autoHibernate)) {
      this.hibernateIdleSince.delete(slug)
      return
    }
    const idleMin = hibernateIdleMin(ctx.cfg.autoHibernate)
    const preWoken = this.preWoken.get(slug)
    const ignored = (role: string): boolean => {
      const at = preWoken?.get(role)
      return at !== undefined && now - at < PREWAKE_IGNORE_MS
    }
    const all = ctx.sessions.list()
    // 预唤醒的会话在启动 / 就绪阶段的状态（starting / busy）不阻止休眠，也不打断空闲计时
    const sessions = all.filter((s) => !(ignored(s.role) && (s.status === 'starting' || s.status === 'busy')))
    const own = slug === this.h.selfProject
    const busyOperations: string[] = []
    if (own && this.h.releaser.state.phase === 'releasing') busyOperations.push('正在发布')
    if (own && this.h.updater.state.phase === 'building') busyOperations.push('正在构建自动更新')
    if (ctx.login.view.profiles.length > 0 || ctx.login.authRequired.size > 0) busyOperations.push('登录流程进行中')
    if (ctx.research.working) busyOperations.push('调研助手正在查')
    if (ctx.appMerge.working) busyOperations.push('app 正在合并')
    if (ctx.checkSetup.working) busyOperations.push('合并检查正在试跑')
    if (ctx.fullTest.working) busyOperations.push('全量测试正在运行')
    if (sessions.some((r) => r.status === 'starting')) busyOperations.push('会话启动 / worktree 初始化中')
    const discussions = await ctx.board.listDiscussions('answered')
    const tasks = await ctx.board.listTasks()
    const blockers = hibernateBlockers({
      now,
      idleMin,
      tasks,
      phases: await ctx.board.listPhases(),
      sessions,
      pendingInjection: ctx.bridge.pending > 0 || [...ctx.injectors.values()].some((i) => i.pending > 0),
      lastUserInputAt: (name) => this.h.ptyHub.lastUserInputAt(name),
      interventionActive: (name) => this.h.interventions.isActive(name),
      busyOperations,
      answeredDiscussions: discussions.length,
      architectWaits: await ctx.architectWaits.pendingIds(tasks),
      lastUserMessageAt: this.lastUserMessage.get(slug)
    })
    if (blockers.length > 0) {
      this.hibernateIdleSince.delete(slug)
      return
    }
    const since = this.hibernateIdleSince.get(slug) ?? now
    this.hibernateIdleSince.set(slug, since)
    if (now - since < idleMin * 60_000) return
    let n = 0
    let aborted: string | undefined
    for (const s of all) {
      if (s.status !== 'idle') continue
      // 每休眠一个会话前重新检查（TK-406）：检查与执行之间用户发了消息 / 有待投递注入 / 该会话已不空闲，就中止本轮
      aborted = this.sweepAbortReason(ctx, s.role, seq0)
      if (aborted) break
      const last = this.lastUserMessage.get(slug)
      const reason = `项目空闲自动休眠（检查于 ${new Date(now).toISOString()}，最近用户消息 ${last === undefined ? '无' : new Date(last).toISOString()}）`
      if (await ctx.sessions.hibernate(s.role, reason)) n++
    }
    this.hibernateIdleSince.delete(slug)
    if (n > 0) {
      await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', routine: true, text: `项目空闲 ${idleMin} 分钟，已休眠 ${n} 个会话，有新消息时自动唤醒${aborted ? `（因${aborted}中止，其余会话保持运行）` : ''}` })
    }
  }

  /** 休眠某会话前的即时检查；返回中止原因（null = 可以休眠）。 */
  private sweepAbortReason(ctx: ProjectContext, role: string, seq0: number): string | undefined {
    const slug = ctx.cfg.slug
    if ((this.userMessageSeq.get(slug) ?? 0) !== seq0) return '用户刚发了消息'
    if (ctx.bridge.pending > 0 || [...ctx.injectors.values()].some((i) => i.pending > 0)) return '有待投递的消息'
    const rt = ctx.sessions.list().find((r) => r.role === role)
    if (!rt || rt.status !== 'idle') return `${role} 已不空闲`
    return undefined
  }

  /**
   * 用户在主入口 / 讨论回复框开始输入（窗口 → 项目）：预唤醒休眠中的 triage / architect / task-manager（TK-295）。
   * 同项目 2 分钟内只触发一次；已在运行、被临时禁用、因额度限制挂起的会话不处理；失败只写日志。
   * 返回被唤醒的会话名。
   */
  async preWakeOnTyping(windowId: WindowId, now: number = Date.now()): Promise<string[]> {
    return this.preWakeProject(this.h.requireBound(windowId), now)
  }

  async preWakeProject(ctx: ProjectContext, now: number = Date.now()): Promise<string[]> {
    const slug = ctx.cfg.slug
    const last = this.lastPreWake.get(slug)
    if (last !== undefined && now - last < PREWAKE_THROTTLE_MS) return []
    this.lastPreWake.set(slug, now)
    const woken: string[] = []
    for (const role of PREWAKE_ROLES) {
      const rt = ctx.sessions.list().find((r) => r.role === role)
      if (!rt || rt.status !== 'dormant') continue
      const disabled = ctx.cfg.sessions.find((c) => c.role === role)?.disabled
      if (disabled && isDisabledNow(disabled, now)) continue
      // 额度限制期间不唤醒，也不登记「重置后唤醒」（wakeSession 会 deferWake，这里在它之前拦掉）
      if (this.h.quota.limitOf(ctx, role)) continue
      try {
        if (this.h.injection.wakeSession(ctx, rt.name)) {
          woken.push(rt.name)
          const m = this.preWoken.get(slug) ?? new Map<string, number>()
          m.set(role, now)
          this.preWoken.set(slug, m)
          void this.logWakeLatency(ctx, role, rt.name, now)
        }
      } catch (e) {
        console.error(`[预唤醒] 唤醒 ${rt.name} 失败：`, errMsg(e))
      }
    }
    if (woken.length > 0) {
      await ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', routine: true, text: `用户开始输入，预唤醒 ${woken.map((n) => ctx.sessions.list().find((r) => r.name === n)?.role ?? n).join(' / ')}` })
        .catch((e: unknown) => console.error('[预唤醒] 写时间线事件失败：', errMsg(e)))
    }
    return woken
  }

  /** 记录会话从唤醒到就绪（离开 dormant / starting）的耗时；最多等 2 分钟。 */
  private async logWakeLatency(ctx: ProjectContext, role: string, name: string, t0: number): Promise<void> {
    const deadline = Date.now() + 120_000
    for (;;) {
      const rt = ctx.sessions.list().find((r) => r.role === role)
      if (!rt) return
      if (rt.status !== 'dormant' && rt.status !== 'starting') {
        console.error(`[预唤醒] ${name} 就绪（${rt.status}），耗时 ${Math.max(0, Date.now() - t0)}ms`)
        return
      }
      if (Date.now() > deadline) {
        console.error(`[预唤醒] ${name} 2 分钟内仍未就绪（${rt.status}）`)
        return
      }
      await new Promise((r) => setTimeout(r, 500))
    }
  }
}
