import { resolveProfile } from '../session/modelProvider'
import { ContextMonitor, createContextReader, DEFAULT_CONTEXT_WINDOWS, type TranscriptUsage } from '../session/contextUsage'
import { matchesConfiguredModel } from '../../shared/modelName'
import { CONTEXT_CHECK_MS, APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

/** ContextMonitorService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ContextMonitorServiceHost = Pick<AppController, 'contexts' | 'deps' | 'quota'>

/** 会话 context 占用、压缩次数与模型不一致检测（TK-54） */
export class ContextMonitorService {
  contextTimer: ReturnType<typeof setInterval> | undefined
  private readonly contextReader: (cwd: string, sessionId: string) => Promise<TranscriptUsage | undefined>
  private checkingContext = false
  /** 已报告过模型不一致的会话 → 当时的真实模型（去重） */
  private readonly modelMismatchReported = new Map<string, string>()

  private readonly h: ContextMonitorServiceHost

  constructor(h: ContextMonitorServiceHost) {
    this.h = h
    this.contextReader = h.deps.readContext ?? createContextReader()
  }

  /** 开始低频（约 15 秒）轮询各存活会话的 context 占用（读 transcript 末尾，读不到就留空）。 */
  startContextMonitor(): void {
    this.contextTimer ??= setInterval(() => void this.refreshContext(), CONTEXT_CHECK_MS)
  }

  /** 配置了有效上限的会话：占用从接近 / 超过上限明显回落，说明 Claude Code 刚自动压缩过，在时间线写一条中性事件（TK-95；上限用会话运行时的有效上限，TK-59）。 */
  private noteCompactions(ctx: ProjectContext, before: ReadonlyMap<string, number | undefined>): void {
    for (const s of ctx.sessions.list()) {
      const limit = s.contextLimit
      const prev = before.get(s.name)
      if (limit === undefined || prev === undefined || s.contextTokens === undefined) continue
      if (prev >= limit * 0.85 && s.contextTokens < prev * 0.7) {
        ctx.events
          .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', routine: true, ref: s.name, text: `已自动压缩 ${s.name} 的上下文（${prev.toLocaleString('en-US')} → ${s.contextTokens.toLocaleString('en-US')} tokens，上限 ${limit.toLocaleString('en-US')}）` })
          .catch((e: unknown) => console.error('[context] 写入压缩事件失败：', errMsg(e)))
      }
    }
  }

  /** 会话的 Model Provider 是否官方（没有指向第三方 base URL）；解析不了时按名字判断。 */
  private isOfficialProfile(ctx: ProjectContext, role: string): boolean {
    const name = ctx.sessions.effectiveProviderOf(role) // 绑定槽位的会话按 Profile 解析后的 provider（TK-325）
    if (!name) return true
    try {
      const p = resolveProfile(name)
      if (p) return p.set['ANTHROPIC_BASE_URL'] === undefined
    } catch {
      // 缺少 secret 等：退回按名字判断
    }
    return name === 'claude-official'
  }

  /** 真实模型与配置不符：写一条事件（同一会话、同一真实模型只写一次）。 */
  private checkModelMismatch(ctx: ProjectContext): void {
    for (const s of ctx.sessions.list()) {
      const actual = s.actualModel
      // 期望模型按当前 Profile 实时解析（TK-352）：不用会话运行时缓存的 model——app 重启后它可能是智能 Profile 未确认网络时的占位值；
      // 智能 Profile 等待网络确认时没有可比的期望值，跳过（保留已有的去重记录，确认后再比较）
      const configured = ctx.sessions.configuredModelOf(s.role)
      if (configured === undefined) continue
      if (!actual || matchesConfiguredModel(configured, actual)) {
        this.modelMismatchReported.delete(s.name)
        continue
      }
      if (this.modelMismatchReported.get(s.name) === actual) continue
      this.modelMismatchReported.set(s.name, actual)
      ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_env_mismatch', ref: s.name, text: `会话 ${s.name} 实际使用的模型（${actual}）与配置（${configured}）不一致，可能是环境变量覆盖或 profile 错误` })
        .catch((e: unknown) => console.error('[context] 写入模型不一致事件失败：', errMsg(e)))
    }
  }

  /** 立即刷新一轮（测试 / 手动触发）。 */
  async refreshContext(): Promise<void> {
    if (this.checkingContext) return
    this.checkingContext = true
    try {
      const windows = { ...DEFAULT_CONTEXT_WINDOWS, ...this.h.deps.settings.contextWindow }
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        const before = new Map(ctx.sessions.list().map((s) => [s.name, s.contextTokens]))
        await new ContextMonitor({
          sessions: () => ctx.sessions.list(),
          read: this.contextReader,
          windows,
          officialProfile: (s) => this.isOfficialProfile(ctx, s.role),
          // 有效 context 上限（TK-59）：会话显式设置 > 槽位（缺省 400k，0 = 不限），已与模型窗口取小；
          // 槽位名与截断前的原始上限一并带出（TK-61，左栏来源文案用）
          configuredLimit: (s) => {
            const cfg = ctx.cfg.sessions.find((x) => x.role === s.role)
            if (!cfg) return undefined
            const eff = ctx.sessions.effectiveContextLimitOf(cfg)
            if (eff.source === 'none' || eff.limit === undefined) return undefined
            return {
              limit: eff.limit,
              source: eff.source === 'slot' ? 'slot' : 'session',
              ...(eff.source === 'slot' && cfg.profileSlot !== undefined ? { slot: cfg.profileSlot } : {}),
              ...(eff.beforeWindow !== undefined ? { raw: eff.beforeWindow } : {})
            }
          },
          set: (name, info) => ctx.sessions.setContext(name, info)
        }).tick()
        this.checkModelMismatch(ctx)
        this.noteCompactions(ctx, before)
      }
      await this.h.quota.scan() // token 限额检测（TK-224）：复用同一轮低频巡检，不另开轮询
    } catch (e) {
      console.error('[context] 刷新 context 占用失败：', errMsg(e))
    } finally {
      this.checkingContext = false
    }
  }
}
