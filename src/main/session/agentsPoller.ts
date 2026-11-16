import type { AgentListEntry } from '../../shared/types'

/** 会话列表轮询的间隔（毫秒）。settings.json 的 `agentsPoll` 可覆盖。 */
export interface AgentsPollIntervals {
  /** 稳态间隔 */
  steadyMs: number
  /** 过渡态（启动 / 停止 / 重启 / 登录流程中 / 刚有用户操作）间隔 */
  fastMs: number
  /** 窗口全部不可见、或没有已打开项目时的间隔 */
  idleMs: number
  /** 过渡态结束后继续保持快速间隔的时长 */
  fastHoldMs: number
}

export const DEFAULT_AGENTS_POLL: AgentsPollIntervals = { steadyMs: 10_000, fastMs: 2000, idleMs: 30_000, fastHoldMs: 30_000 }

export type AgentsResult = { ok: true; entries: AgentListEntry[] } | { ok: false; error: string }

/** SessionManager 看到的共享轮询：订阅结果、有用户操作时通知"进入过渡态"。 */
export interface AgentsFeed {
  subscribe(cb: (r: AgentsResult) => Promise<void> | void): () => void
  /** 有启停 / 重启等操作：立即进入快速间隔并尽快再轮询一次 */
  poke(): void
}

export interface NextIntervalInput {
  now: number
  /** 此刻是否有项目处于过渡态 */
  transient: boolean
  /** 最近一次观察到过渡态的时刻（含 poke） */
  lastTransientAt: number | undefined
  visible: boolean
  openProjects: number
  cfg: AgentsPollIntervals
}

/** 自适应间隔的状态机：过渡态（及结束后 fastHoldMs 内）→ fast；窗口不可见 / 无项目 → idle；否则 steady。 */
export function nextInterval(i: NextIntervalInput): number {
  if (i.transient || (i.lastTransientAt !== undefined && i.now - i.lastTransientAt < i.cfg.fastHoldMs)) return i.cfg.fastMs
  if (!i.visible || i.openProjects === 0) return i.cfg.idleMs
  return i.cfg.steadyMs
}

export interface AgentsPollerDeps {
  list: () => Promise<AgentListEntry[]>
  intervals: () => AgentsPollIntervals
  /** 任一项目此刻处于过渡态 */
  transient: () => boolean
  /** 是否有可见窗口 */
  visible: () => boolean
  openProjects: () => number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  /** 统计每次 exec 用（可选） */
  onError?: (msg: string) => void
}

/**
 * app 级共享的 `claude agents --json` 轮询（每次完整启动 claude CLI，开销大）：全 app 只有一个，
 * 同一时刻最多一个在途请求（上一次未返回就跳过本轮），结果分发给各项目的 SessionManager。
 * 没有订阅者时不轮询。
 */
export class AgentsPoller implements AgentsFeed {
  private readonly subs = new Set<(r: AgentsResult) => Promise<void> | void>()
  private timer: unknown
  private inFlight = false
  private lastPollAt: number | undefined
  private lastTransientAt: number | undefined
  /** 轮询计数（度量 / 测试用） */
  polls = 0

  constructor(private readonly deps: AgentsPollerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  subscribe(cb: (r: AgentsResult) => Promise<void> | void): () => void {
    this.subs.add(cb)
    // 新订阅者（项目刚激活）：尽快拿到一次结果
    if (this.subs.size === 1 || this.lastPollAt === undefined || this.now() - this.lastPollAt > 2000) this.schedule(0)
    return () => {
      this.subs.delete(cb)
      if (this.subs.size === 0) this.cancel()
    }
  }

  poke(): void {
    this.lastTransientAt = this.now()
    if (this.subs.size === 0) return
    const { fastMs } = this.deps.intervals()
    const since = this.lastPollAt === undefined ? Infinity : this.now() - this.lastPollAt
    this.schedule(Math.max(0, fastMs - since))
  }

  /** 距上次轮询应有的间隔，按当前状态计算 */
  private interval(): number {
    const transient = this.deps.transient()
    if (transient) this.lastTransientAt = this.now()
    return nextInterval({ now: this.now(), transient, lastTransientAt: this.lastTransientAt, visible: this.deps.visible(), openProjects: this.deps.openProjects(), cfg: this.deps.intervals() })
  }

  private cancel(): void {
    if (this.timer !== undefined) (this.deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(this.timer)
    this.timer = undefined
  }

  private schedule(ms: number): void {
    this.cancel()
    if (this.subs.size === 0) return
    this.timer = (this.deps.setTimer ?? setTimeout)(() => void this.tick(), ms)
  }

  private async tick(): Promise<void> {
    this.timer = undefined
    if (this.subs.size === 0) return
    if (this.inFlight) {
      this.schedule(this.deps.intervals().fastMs) // 上一次未返回：跳过本轮
      return
    }
    this.inFlight = true
    let result: AgentsResult
    try {
      this.polls++
      result = { ok: true, entries: await this.deps.list() }
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) }
    } finally {
      this.inFlight = false
    }
    this.lastPollAt = this.now()
    for (const cb of [...this.subs]) {
      try {
        await cb(result)
      } catch (e) {
        this.deps.onError?.(`处理会话列表失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    // 订阅者处理中可能触发了 poke（已重新排期），此时不覆盖
    if (this.timer === undefined) this.schedule(this.interval())
  }

  dispose(): void {
    this.subs.clear()
    this.cancel()
  }
}
