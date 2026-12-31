import { occupiesWorker } from '@flagship/board-core'
import { join } from 'node:path'
import { isWorker } from '../../shared/roles'
import type { QuotaLimit } from '../../shared/quota'
import { quotaWaitText } from '../../shared/quota'
import { QuotaEngine, type QuotaFile, type QuotaTarget } from '../quota'
import { QuotaUsageService } from '../quotaUsage'
import { writeFileAtomic } from '../store/atomicFile'
import { resolveProfile } from '../session/modelProvider'
import { createApiErrorReader } from '../session/contextUsage'
import { APP_EVENT_ACTOR, USER, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'
import { asObject, readDataFile } from '../store/dataFile'

export const loadQuotaFile = async (file: string): Promise<QuotaFile | undefined> => (await readDataFile(file, asObject)) as QuotaFile | undefined

/** QuotaService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type QuotaServiceHost = Pick<AppController, 'contexts' | 'deps' | 'deliver' | 'overview' | 'requeueUnroutedInputs'>

/** token 限额（TK-224）的 app 侧：把 {@link QuotaEngine} 接到各项目的会话 / 看板 / 注入队列 / 事件时间线。 */
export class QuotaService {
  readonly engine: QuotaEngine
  /** Claude 5 小时 / 周额度读数（TK-266）：没有 provider 时显示「额度未接入」，取不到数字退回限额事件 */
  readonly usage: QuotaUsageService
  private restored = false

  constructor(private readonly h: QuotaServiceHost) {
    const file = join(h.deps.paths.dataDir, 'quota.json')
    const readError = h.deps.readApiError ?? createApiErrorReader()
    const ctxOf = (slug: string): ProjectContext | undefined => h.contexts.get(slug)
    const now = h.deps.quotaClock?.now ?? Date.now
    this.usage = new QuotaUsageService({
      ...(h.deps.quotaUsageProvider ? { provider: h.deps.quotaUsageProvider } : {}),
      now,
      officialLimit: () => {
        const l = this.engine.limitOf('official')
        return l ? { kind: l.kind, ...(l.resetAt === undefined ? {} : { resetsAt: new Date(l.resetAt).toISOString() }) } : undefined
      },
      onChange: () => h.overview.changed(),
      log: (m) => console.error(`[额度] ${m}`)
    })
    this.engine = new QuotaEngine({
      now: h.deps.quotaClock?.now ?? Date.now,
      setTimer: h.deps.quotaClock?.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: h.deps.quotaClock?.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)),
      load: () => loadQuotaFile(file),
      save: (f) => writeFileAtomic(file, JSON.stringify(f, null, 2) + '\n', { mode: 0o600 }),
      targets: () => this.targets(),
      readError: (t) => (t.sessionId && t.cwd ? readError(t.cwd, t.sessionId) : Promise.resolve(undefined)),
      hibernate: async (t, reason) => {
        const ctx = ctxOf(t.slug)
        const ok = (await ctx?.sessions.hibernate(t.role, reason, { force: true })) === true
        // triage 因限额休眠（TK-296）：刚写给它、还没转发的用户输入被「吃掉」了，重新入队，额度恢复后补送
        if (ok && ctx && t.name === ctx.triageName) await h.requeueUnroutedInputs(ctx).catch((e: unknown) => console.error('[限额] 重新入队未转发的用户输入失败：', errMsg(e)))
        return ok
      },
      wake: (t) => {
        ctxOf(t.slug)?.sessions.wake(t.role).catch((e: unknown) => console.error(`[限额] 唤醒 ${t.name} 失败：`, errMsg(e)))
      },
      activeTasks: async (t) => (await ctxOf(t.slug)?.board.listTasks())?.filter((x) => x.assignee === t.name && occupiesWorker(x)) ?? [],
      noteTask: async (t, id, note) => void (await ctxOf(t.slug)?.board.updateTask(id, APP_EVENT_ACTOR, { note })),
      releaseTask: async (t, id, note) => void (await ctxOf(t.slug)?.board.updateTask(id, APP_EVENT_ACTOR, { status: 'todo', note })),
      continueTask: (t, taskId, text) => {
        const ctx = ctxOf(t.slug)
        if (ctx) this.h.deliver(ctx, t.name, `quota:${taskId}:${Date.now()}`, text, 'notice')
      },
      notifyUser: async (slug, text) => void (await ctxOf(slug)?.events.append({ actor: APP_EVENT_ACTOR, kind: 'message_to_user', text })),
      setBadge: (t, info) => ctxOf(t.slug)?.sessions.setQuota(t.name, info),
      log: (m) => console.error(`[限额] ${m}`)
    })
  }

  /** 会话所属账号：官方（没有指向第三方 base URL）为 `official`，否则为 Model Provider 名。 */
  private profileKey(ctx: ProjectContext, role: string): string {
    const name = ctx.sessions.effectiveProviderOf(role) ?? 'claude-official' // 按 Profile 解析后的 provider（TK-325）
    try {
      const p = resolveProfile(name)
      if (p) return p.set['ANTHROPIC_BASE_URL'] === undefined ? 'official' : name
    } catch {
      // 缺少 secret 等：退回按名字判断
    }
    return name === 'claude-official' ? 'official' : name
  }

  private targets(): QuotaTarget[] {
    const out: QuotaTarget[] = []
    for (const ctx of this.h.contexts.values()) {
      for (const s of ctx.sessions.list()) {
        const cfg = ctx.cfg.sessions.find((x) => x.role === s.role)
        out.push({ slug: ctx.cfg.slug, role: s.role, name: s.name, profile: this.profileKey(ctx, s.role), status: s.status, sessionId: s.sessionId, cwd: s.cwd, isWorker: cfg ? isWorker(cfg) : false })
      }
    }
    return out
  }

  /** 随 context 监控巡检一轮；首次调用时先恢复持久化的状态与定时。 */
  async scan(): Promise<void> {
    if (!this.restored) {
      this.restored = true
      await this.engine.restore()
    }
    await this.engine.scan()
    void this.usage.refresh() // 额度读数：内部节流（5 分钟），没有 provider 时什么也不做
  }

  /** 会话 Model Provider 变更后立即让徽标与新 profile 的限额一致（TK-276）。 */
  syncBadges(): Promise<void> {
    return this.engine.syncBadges()
  }

  /** 该项目的某个角色当前所属账号的限额（没有则 undefined）：自动唤醒、派单据此跳过。 */
  limitOf(ctx: ProjectContext, role: string): QuotaLimit | undefined {
    return this.engine.limitOf(this.profileKey(ctx, role))
  }

  /** 登记被限额跳过的自动唤醒（TK-275）：重置后由限额引擎一并唤醒。 */
  deferWake(ctx: ProjectContext, role: string): void {
    this.engine.deferWake(this.profileKey(ctx, role), ctx.cfg.slug, role)
  }

  /** 派单等待原因里的「限额中，HH:MM 重置」（没有限额返回 undefined）。 */
  waitText(ctx: ProjectContext, role: string, now: number = Date.now()): string | undefined {
    const l = this.limitOf(ctx, role)
    return l ? quotaWaitText(l, now) : undefined
  }

  /**
   * 用户在限额徽标上点「额度已恢复，立即解除」（本机看板 TK-64）：额度提前恢复时手动解除，
   * 行为与到点自动恢复完全一致——复用 QuotaEngine.resume(profile)（清状态与定时器、持久化、
   * 清全部相关会话的徽标、唤醒休眠会话与登记过的待唤醒会话、给有进行中任务的 worker 注入「继续 TK-n」）。
   * 账号按该会话当前所属的 profile 解析；该账号当前没有限额时不做任何事并返回 false。
   * 时间线写一条说明（谁手动解除了哪个账号的限额）；写事件失败不影响解除本身。
   */
  async manualResume(ctx: ProjectContext, role: string): Promise<boolean> {
    const profile = this.profileKey(ctx, role)
    const label = profile === 'official' ? '官方 Claude 账号' : `profile ${profile}`
    if (!this.engine.limitOf(profile)) return false
    await this.engine.resume(profile)
    await ctx.events
      .append({ actor: USER, kind: 'notice', level: 'info', text: `用户手动解除 ${label} 的限额（点徽标「额度已恢复，立即解除」，对同一账号下的全部会话生效）` })
      .catch((e: unknown) => console.error('[限额] 写入手动解除事件失败：', errMsg(e)))
    return true
  }
}
