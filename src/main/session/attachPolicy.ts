/**
 * 终端 attach 的按需策略（TK-116）：每个会话常驻一个 `claude attach` 进程约 70MB，19 个会话 1.3GB，
 * 而绝大多数终端从没被打开。attach 只在"需要"时建立，需要消失后保留一小段时间再断开（断开不影响 bg 会话本身）。
 *
 * 必须挂载（pinned，不受数量上限限制）：
 * - view    窗口里正在看这个会话的终端（含干预）；
 * - inject  有待注入的消息（triage 转发 / 走查 / 登录恢复等），或刚注入不久（看得到注入后的首个错误）；
 * - login   登录流程里的执行会话与恢复观察中的会话（需要写 /login 与读取输出）；
 * - startup 刚（重新）启动的会话：启动期的认证失败只出现在终端输出里；
 * - probe   忙碌很久的会话：巡检的"可能卡住"靠 attach 输出判断，需要观察。
 * 保留（resident）：离开"必须挂载"后 idleMs 内、最近使用的最多 maxResident 个（LRU），重新选中时秒开。
 */
export type AttachReason = 'view' | 'inject' | 'login' | 'startup' | 'probe' | 'resident'

export interface AttachPolicyConfig {
  /** 离开可见 / 用完后保留多久再断开（毫秒） */
  idleMs: number
  /** 非必须挂载但仍保留的会话数上限（LRU） */
  maxResident: number
  /** 刚启动的会话保持挂载多久（毫秒） */
  startupMs: number
  /** 注入后保持挂载多久（毫秒） */
  injectHoldMs: number
  /** 策略创建后这段时间内观察到的 starting 不算"重启"（app 启动时所有会话都在恢复，不应全部挂载） */
  warmupMs: number
}

export const DEFAULT_ATTACH_POLICY: AttachPolicyConfig = {
  idleMs: 5 * 60_000,
  maxResident: 3,
  startupMs: 90_000,
  injectHoldMs: 3 * 60_000,
  warmupMs: 30_000
}

export interface PolicySession {
  name: string
  /** 会话存活（有 bgId 且状态为 busy / idle / waiting） */
  alive: boolean
  status: string
}

export interface PolicyDemand {
  /** 窗口正在看的会话 */
  viewed: ReadonlySet<string>
  /** 当前有待注入消息的会话 */
  injecting: ReadonlySet<string>
  /** 登录流程涉及的会话 */
  login: ReadonlySet<string>
  /** 忙碌很久、需要观察输出的会话 */
  probe: ReadonlySet<string>
}

export type AttachDecision = Map<string, AttachReason>

export class AttachPolicy {
  private readonly lastNeeded = new Map<string, number>()
  private readonly injectUntil = new Map<string, number>()
  private readonly startupUntil = new Map<string, number>()
  private readonly prevStatus = new Map<string, string>()
  private readonly createdAt: number

  constructor(
    private readonly config: () => AttachPolicyConfig,
    now: number
  ) {
    this.createdAt = now
  }

  /** 决定此刻应挂载的会话（只含存活的会话）及原因。 */
  decide(now: number, sessions: readonly PolicySession[], demand: PolicyDemand): AttachDecision {
    const cfg = this.config()
    for (const name of demand.injecting) this.injectUntil.set(name, now + cfg.injectHoldMs)
    for (const s of sessions) {
      const prev = this.prevStatus.get(s.name)
      // 状态变成 starting：app 刚（重启）启动它；app 启动初期观察到的 starting 不算
      if (s.status === 'starting' && prev !== 'starting' && (prev !== undefined || now - this.createdAt > cfg.warmupMs)) {
        this.startupUntil.set(s.name, now + cfg.startupMs)
      }
      this.prevStatus.set(s.name, s.status)
    }
    const out: AttachDecision = new Map()
    const pinnedReason = (name: string): AttachReason | undefined => {
      if (demand.viewed.has(name)) return 'view'
      if (demand.login.has(name)) return 'login'
      if ((this.injectUntil.get(name) ?? 0) > now) return 'inject'
      if ((this.startupUntil.get(name) ?? 0) > now) return 'startup'
      if (demand.probe.has(name)) return 'probe'
      return undefined
    }
    const alive = new Set(sessions.filter((s) => s.alive).map((s) => s.name))
    for (const name of alive) {
      const reason = pinnedReason(name)
      if (reason) {
        out.set(name, reason)
        this.lastNeeded.set(name, now)
      }
    }
    // 保留：最近使用过且还没过期的，按最近使用排序取前 maxResident 个
    const resident = [...alive]
      .filter((n) => !out.has(n) && now - (this.lastNeeded.get(n) ?? -Infinity) < cfg.idleMs)
      .sort((a, b) => (this.lastNeeded.get(b) as number) - (this.lastNeeded.get(a) as number))
      .slice(0, Math.max(0, cfg.maxResident))
    for (const n of resident) out.set(n, 'resident')
    // 清理已不存在的会话
    const names = new Set(sessions.map((s) => s.name))
    for (const m of [this.lastNeeded, this.injectUntil, this.startupUntil, this.prevStatus]) for (const k of [...m.keys()]) if (!names.has(k)) m.delete(k)
    return out
  }

  /** 下一次需要重新评估的时间（用于定时器）；没有返回 undefined。 */
  nextExpiry(now: number): number | undefined {
    const cfg = this.config()
    const times = [
      ...[...this.lastNeeded.values()].map((t) => t + cfg.idleMs),
      ...this.injectUntil.values(),
      ...this.startupUntil.values()
    ].filter((t) => t > now)
    return times.length === 0 ? undefined : Math.min(...times)
  }
}
