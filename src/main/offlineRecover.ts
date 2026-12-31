import { isRunningStatus } from '../shared/sessionState'
import type { SessionStatus } from '../shared/types'

/** 意外离线自动拉起（TK-193）的节奏：第一次在发现离线 10 秒后（避开正在进行的启停），之后按退避；最多 3 次。 */
export const RECOVER_DELAYS_MS = [10_000, 60_000, 5 * 60_000] as const
/** 前 2 次尝试恢复对话（--resume），之后（第 3 次）改为以新会话启动 */
export const RESUME_ATTEMPTS = 2
/** 拉起成功后会话稳定运行这么久，才清掉失败计数（避免起了又掉的会话无限循环） */
export const STABLE_MS = 10 * 60_000

export interface RecoverCandidate {
  name: string
  role: string
  status: SessionStatus
  /** 需要重新登录：走登录流程（TK-63），不在这里重试 */
  authRequired?: boolean
  /** 该会话此刻有启停 / 休眠 / 重启操作在途 */
  busy?: boolean
}

export interface OfflineRecovererDeps {
  enabled: () => boolean
  sessions: () => RecoverCandidate[]
  /** 用户在界面手动停止的会话（不拉起） */
  isManuallyStopped: (name: string) => boolean
  /** 与手动“重启”同一路径；fresh = 以新会话启动 */
  restart: (role: string, opts: { fresh: boolean }) => Promise<void>
  /** 启动后核实会话真的起来了（since = 本次尝试开始时间） */
  verify: (role: string, since: number) => Promise<{ ok: true } | { ok: false; reason: string }>
  /** 记一条时间线事件（拉起中 / 已恢复） */
  log: (text: string) => void
  logError: (text: string) => void
  /** 3 次仍失败：标记会话为错误状态（不再自动重试）并通知用户 */
  giveUp: (role: string, name: string, reason: string) => void | Promise<void>
  now?: () => number
}

interface State {
  attempts: number
  /** 下一次尝试的时间 */
  nextAt: number
  gaveUp: boolean
  /** 最近一次拉起成功的时间 */
  okAt?: number
}

/**
 * 意外离线的受管会话自动拉起：状态为 offline、不是用户手动停止、不需要登录的会话，
 * 自动重新启动——前 2 次 --resume，第 3 次以新会话；失败按 10 秒 / 1 分钟 / 5 分钟退避，3 次仍失败就放弃（giveUp：左栏显示错误、通知用户一次）。
 * 休眠（dormant）、手动停止、需要登录的会话不在此列；用户手动重启或会话自己恢复后，计数自动清除。
 */
export class OfflineRecoverer {
  private readonly states = new Map<string, State>()
  private running = false

  constructor(private readonly deps: OfflineRecovererDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** 该会话是否已被放弃（界面 / session_wake 据此区分“正在自动拉起”与“需要人工处理”）。 */
  gaveUp(name: string): boolean {
    return this.states.get(name)?.gaveUp === true
  }

  /** 该会话离线且在自动拉起的范围内（不含已放弃）：session_wake 据此触发立即拉起。 */
  recoverable(c: RecoverCandidate): boolean {
    // failed：我们自己上一次拉起失败留下的（doStart 失败会标 failed），继续按退避重试；非本机制造成的 failed 不碰
    const down = c.status === 'offline' || (c.status === 'failed' && this.states.has(c.name))
    return down && !this.deps.isManuallyStopped(c.name) && c.authRequired !== true && !this.gaveUp(c.name)
  }

  /** 巡检一轮（定期调用）；一次只处理一个会话。返回本轮尝试拉起的角色。 */
  async tick(): Promise<string | undefined> {
    const now = this.now()
    const list = this.deps.sessions()
    for (const c of list) this.settle(c, now)
    if (!this.deps.enabled() || this.running) return undefined
    for (const c of list) {
      if (c.busy || !this.recoverable(c)) continue
      let st = this.states.get(c.name)
      if (!st) {
        st = { attempts: 0, nextAt: now + RECOVER_DELAYS_MS[0], gaveUp: false }
        this.states.set(c.name, st)
      }
      if (now < st.nextAt) continue
      await this.attempt(c, st)
      return c.role
    }
    return undefined
  }

  /** session_wake 等场景：该会话属于意外离线则立即拉起一次（计入尝试次数，不等退避）；不属于返回 false。 */
  async recoverNow(c: RecoverCandidate): Promise<boolean> {
    if (!this.recoverable(c) || c.busy || this.running) return false
    const st = this.states.get(c.name) ?? { attempts: 0, nextAt: this.now(), gaveUp: false }
    this.states.set(c.name, st)
    await this.attempt(c, st)
    return true
  }

  /** 清理状态：会话在线并稳定 / 手动停止 / 已放弃但被用户处理（离开 failed）后清掉记录。 */
  private settle(c: RecoverCandidate, now: number): void {
    const st = this.states.get(c.name)
    if (!st) return
    if (this.deps.isManuallyStopped(c.name)) return void this.states.delete(c.name)
    const down = !isRunningStatus(c.status)
    if (!down) {
      // 在线：已放弃的说明用户手动处理好了，直接清；拉起成功的稳定运行一段时间后清
      if (st.gaveUp || (st.okAt !== undefined && now - st.okAt >= STABLE_MS)) this.states.delete(c.name)
    } else if (c.status === 'dormant') this.states.delete(c.name)
  }

  private async attempt(c: RecoverCandidate, st: State): Promise<void> {
    this.running = true
    const n = st.attempts + 1
    const fresh = n > RESUME_ATTEMPTS
    const since = this.now()
    st.attempts = n
    this.deps.log(`${c.name} 意外离线，自动拉起（第 ${n}/${RECOVER_DELAYS_MS.length} 次，${fresh ? '以新会话启动' : '恢复对话'}）`)
    let reason: string | undefined
    try {
      await this.deps.restart(c.role, { fresh })
      const v = await this.deps.verify(c.role, since)
      if (v.ok) {
        st.okAt = this.now()
        this.deps.log(`${c.name} 已自动拉起（第 ${n} 次）`)
        return
      }
      reason = v.reason
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e)
    } finally {
      this.running = false
    }
    this.deps.logError(`自动拉起 ${c.name} 失败（第 ${n}/${RECOVER_DELAYS_MS.length} 次）：${reason}`)
    if (n >= RECOVER_DELAYS_MS.length) {
      st.gaveUp = true
      await this.deps.giveUp(c.role, c.name, `${c.name} 意外离线，自动拉起 ${n} 次仍失败（最后一次：${reason}），不再自动重试，请手动处理`)
      return
    }
    st.nextAt = this.now() + (RECOVER_DELAYS_MS[n] ?? RECOVER_DELAYS_MS[RECOVER_DELAYS_MS.length - 1])
  }
}
