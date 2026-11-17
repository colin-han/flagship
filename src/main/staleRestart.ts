import type { SessionStatus } from '../shared/types'

/** 自动重启的判定参数。 */
export const IDLE_MIN_MS = 60_000
export const USER_INPUT_QUIET_MS = 2 * 60_000
export const COOLDOWN_MS = 10 * 60_000

export interface StaleCandidate {
  name: string
  role: string
  status: SessionStatus
  promptStale?: boolean
  authRequired?: boolean
  stuckMinutes?: number
}

export interface StaleRestarterDeps {
  enabled: () => boolean
  sessions: () => StaleCandidate[]
  /** 用户最近一次在该会话终端里键入的时间 */
  lastUserInputAt: (name: string) => number | undefined
  /** 该会话是否还有排队中 / 进行中的注入（SessionBridge / 注入队列） */
  hasPendingInjection: (name: string) => boolean
  /** 与手动"重启"同一路径（--resume，上下文保留） */
  restart: (role: string) => Promise<void>
  log: (text: string) => void
  onError?: (message: string) => void
  now?: () => number
}

/** triage 负责转发用户消息：放在其他会话之后重启，避免转发被打断。 */
const LAST_ROLE = 'triage'

/**
 * 提示词落后（规则升级 / 附加提示词、模型、env profile 变化）的会话，在空闲时自动重启：
 * 条件（全部满足）——promptStale；idle 已持续 ≥ 60 秒；没有进行中的注入；用户最近 2 分钟没在其终端键入；
 * 不处于"需要登录"或"疑似卡住"。一次只重启一个，同一会话 10 分钟内最多自动重启一次；triage 排在最后。
 */
export class StaleRestarter {
  private readonly idleSince = new Map<string, number>()
  private readonly lastAuto = new Map<string, number>()
  private running = false

  constructor(private readonly deps: StaleRestarterDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** 单个会话现在是否可以自动重启（不含冷却与串行）。 */
  private eligible(s: StaleCandidate, now: number): boolean {
    if (!s.promptStale || s.status !== 'idle') return false
    if (s.authRequired || s.stuckMinutes !== undefined) return false
    const since = this.idleSince.get(s.name)
    if (since === undefined || now - since < IDLE_MIN_MS) return false
    if (this.deps.hasPendingInjection(s.name)) return false
    const typed = this.deps.lastUserInputAt(s.name)
    if (typed !== undefined && now - typed < USER_INPUT_QUIET_MS) return false
    const last = this.lastAuto.get(s.name)
    return last === undefined || now - last >= COOLDOWN_MS
  }

  /** 巡检一轮（定期调用）；返回本轮自动重启的会话角色（最多一个）。 */
  async tick(): Promise<string | undefined> {
    const now = this.now()
    const list = this.deps.sessions()
    // 记录 idle 起点：不是 idle 就清掉，重新计时。
    for (const s of list) {
      if (s.status === 'idle') {
        if (!this.idleSince.has(s.name)) this.idleSince.set(s.name, now)
      } else this.idleSince.delete(s.name)
    }
    if (!this.deps.enabled() || this.running) return undefined
    const stale = list.filter((s) => s.promptStale)
    if (stale.length === 0) return undefined
    const others = stale.filter((s) => s.role !== LAST_ROLE)
    // triage 只在没有其他落后会话时才轮到（其他的还没重启完，先让它们走）。
    const pool = others.length > 0 ? others : stale
    const target = pool.find((s) => this.eligible(s, now))
    if (!target) return undefined
    this.running = true
    this.lastAuto.set(target.name, now) // 冷却从尝试开始算（失败也不连环重试）
    try {
      await this.deps.restart(target.role)
      this.idleSince.delete(target.name)
      this.deps.log(`已自动重启 ${target.name}（提示词或 MCP 工具定义已更新）`)
      return target.role
    } catch (e) {
      this.deps.onError?.(`自动重启 ${target.name} 失败：${e instanceof Error ? e.message : String(e)}`)
      return undefined
    } finally {
      this.running = false
    }
  }
}
