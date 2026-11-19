import { hibernateEnabled, hibernateIdleMin } from '../../shared/hibernate'
import { hibernateBlockers } from '../project/hibernate'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

/** HibernateService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type HibernateServiceHost = Pick<AppController, 'contexts' | 'interventions' | 'ptyHub' | 'releaser' | 'selfProject' | 'updater'>

/** 项目空闲自动休眠（TK-133） */
export class HibernateService {
  /** 各项目开始连续满足"空闲"条件的时间（TK-133）；条件被打破时移除 */
  private readonly hibernateIdleSince = new Map<string, number>()
  private checkingHibernate = false

  private readonly h: HibernateServiceHost

  constructor(h: HibernateServiceHost) {
    this.h = h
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
    if (!hibernateEnabled(ctx.cfg.autoHibernate)) {
      this.hibernateIdleSince.delete(slug)
      return
    }
    const idleMin = hibernateIdleMin(ctx.cfg.autoHibernate)
    const sessions = ctx.sessions.list()
    const own = slug === this.h.selfProject
    const busyOperations: string[] = []
    if (own && this.h.releaser.state.phase === 'releasing') busyOperations.push('正在发布')
    if (own && this.h.updater.state.phase === 'building') busyOperations.push('正在构建自动更新')
    if (ctx.login.view.profiles.length > 0 || ctx.login.authRequired.size > 0) busyOperations.push('登录流程进行中')
    if (ctx.sessions.list().some((r) => r.status === 'starting')) busyOperations.push('会话启动 / worktree 初始化中')
    const discussions = await ctx.board.listDiscussions('answered')
    const blockers = hibernateBlockers({
      now,
      idleMin,
      tasks: await ctx.board.listTasks(),
      phases: await ctx.board.listPhases(),
      sessions,
      pendingInjection: ctx.bridge.pending > 0 || [...ctx.injectors.values()].some((i) => i.pending > 0),
      lastUserInputAt: (name) => this.h.ptyHub.lastUserInputAt(name),
      interventionActive: (name) => this.h.interventions.isActive(name),
      busyOperations,
      answeredDiscussions: discussions.length
    })
    if (blockers.length > 0) {
      this.hibernateIdleSince.delete(slug)
      return
    }
    const since = this.hibernateIdleSince.get(slug) ?? now
    this.hibernateIdleSince.set(slug, since)
    if (now - since < idleMin * 60_000) return
    let n = 0
    for (const s of sessions) {
      if (s.status !== 'idle') continue
      if (await ctx.sessions.hibernate(s.role, '项目空闲自动休眠')) n++
    }
    this.hibernateIdleSince.delete(slug)
    if (n > 0) {
      await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `项目空闲 ${idleMin} 分钟，已休眠 ${n} 个会话，有新消息时自动唤醒` })
    }
  }
}
