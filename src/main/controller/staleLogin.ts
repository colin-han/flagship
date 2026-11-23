import { resolveProfile } from '../session/modelProvider'
import type { LoginAction, LoginView } from '../../shared/login'
import { STALE_CHECK_MS, errMsg } from './constants'
import type { WindowId } from './types'
import type { AppController } from '../appController'

/** StaleLoginService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type StaleLoginServiceHost = Pick<AppController, 'cli' | 'contexts' | 'deps' | 'requireBound'>

/** 提示词落后自动重启（TK-65 / TK-107）、stray 处理与登录流程（TK-63） */
export class StaleLoginService {
  staleTimer: ReturnType<typeof setInterval> | undefined

  private readonly h: StaleLoginServiceHost

  constructor(h: StaleLoginServiceHost) {
    this.h = h
  }

  /** 自动重启落后会话是否开启（设置 autoRestartStaleSessions，默认开）。 */
  autoRestartStale(): boolean {
    return this.h.deps.settings.autoRestartStaleSessions ?? true
  }

  /** 开始定期检查：提示词落后的会话在空闲时自动重启（设置 autoRestartStaleSessions，默认开）。 */
  startStaleRestarts(): void {
    this.staleTimer ??= setInterval(() => void this.runStaleRestarts(), STALE_CHECK_MS)
  }

  /** 立即检查一轮（测试 / 手动触发）：对正在使用的项目各自串行地自动重启至多一个会话。 */
  async runStaleRestarts(): Promise<void> {
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      try {
        await ctx.stale.tick()
        await ctx.recover.tick()
      } catch (e) {
        console.error(`[自动重启] 项目 ${ctx.cfg.slug} 检查失败：`, errMsg(e))
      }
    }
  }

  /** 处理游离会话（同名但不受 app 管理的后台会话）：停止 / 改由 app 管理 / 忽略（TK-70）。 */
  async strayAction(windowId: WindowId, role: string, action: 'stop' | 'adopt' | 'ignore'): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    if (!ctx.sessions.list().some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
    await ctx.sessions.handleStray(role, action)
  }

  /** 用该 profile 的环境探测凭据是否有效；CLI 没有实现探测（测试替身）时视为有效。 */
  async probeProfile(profile: string): Promise<{ ok: boolean; detail?: string }> {
    const cli = this.h.cli()
    if (!cli.probe) return { ok: true }
    const resolved = resolveProfile(profile)
    if (!resolved) return { ok: false, detail: `未知的 Model Provider：${profile}` }
    return cli.probe(resolved)
  }

  async getLoginState(windowId: WindowId): Promise<LoginView> {
    return this.h.requireBound(windowId).login.view
  }

  /** 界面对登录流程的操作（确认框 / 顶部条的按钮）。 */
  async loginAction(windowId: WindowId, action: LoginAction): Promise<void> {
    await this.h.requireBound(windowId).login.act(action)
  }
}
