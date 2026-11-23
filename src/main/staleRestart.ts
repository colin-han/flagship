import type { SessionStatus } from '../shared/types'

/** 自动重启的判定参数。 */
export const IDLE_MIN_MS = 60_000
export const USER_INPUT_QUIET_MS = 2 * 60_000
export const COOLDOWN_MS = 10 * 60_000
/** worker 空闲超过这么久，就不再因为名下有 in_progress 任务而阻止空闲重启（TK-146） */
export const OCCUPIED_IDLE_RELEASE_MS = 2 * 60 * 60_000

export interface StaleCandidate {
  name: string
  role: string
  status: SessionStatus
  promptStale?: boolean
  authRequired?: boolean
  stuckMinutes?: number
  /** worker 组（含 architect）：重启时机是任务边界；infra 组仍是空闲即重启（TK-107） */
  isWorker?: boolean
  /** worker 名下有占用中的任务（in_progress / rejected / claimed；review 不算）：不重启，等任务完成 */
  occupied?: boolean
  /** reviewer 有合并在进行中：不重启 */
  merging?: boolean
}

export interface StaleRestarterDeps {
  enabled: () => boolean
  sessions: () => StaleCandidate[] | Promise<StaleCandidate[]>
  /** 用户最近一次在该会话终端里键入的时间 */
  lastUserInputAt: (name: string) => number | undefined
  /** 该会话是否还有排队中 / 进行中的注入（SessionBridge / 注入队列） */
  hasPendingInjection: (name: string) => boolean
  /** 与手动"重启"同一路径（--resume，上下文保留） */
  restart: (role: string) => Promise<void>
  /**
   * 重启返回后核实会话真的起来了（since = 重启开始时间；TK-193）。缺省不核实。
   * 失败（没出现 session_started / 起来后立刻离线）时不记“已自动重启”，改记错误并交给意外离线自动拉起。
   */
  verify?: (role: string, since: number) => Promise<{ ok: true } | { ok: false; reason: string }>
  log: (text: string) => void
  /** 记一条 error 事件（时间线上可见） */
  logError?: (text: string) => void
  onError?: (message: string) => void
  now?: () => number
}

/** triage 负责转发用户消息：放在其他会话之后重启，避免转发被打断。 */
const LAST_ROLE = 'triage'

/**
 * 提示词落后（规则升级 / 附加提示词、模型、Model Provider、MCP 工具定义变化）的会话，在空闲时自动重启：
 * 条件（全部满足）——promptStale；idle 已持续 ≥ 60 秒；没有进行中的注入；用户最近 2 分钟没在其终端键入；
 * 不处于"需要登录"或"疑似卡住"。worker 类（含 architect）另需名下没有 in_progress / rejected 任务（任务边界，TK-107）；
 * reviewer 合并进行中不重启。一次只重启一个，同一会话 10 分钟内最多自动重启一次；triage 在"符合条件的会话"里排在最后。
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
    if (s.merging) return false // reviewer 合并进行中不重启
    const since = this.idleSince.get(s.name)
    if (since === undefined || now - since < IDLE_MIN_MS) return false
    // 任务进行中的 worker 不重启，等任务离开 in_progress（TK-107）——除非它已空闲满 2 小时（TK-146）：
    // 重启是 --resume、保留上下文；空闲 2 小时说明并不在任务中途，TK-107 要防的"中途被打断"不会发生，
    // 而"暂停了却一直挂在 in_progress"的僵尸任务否则会让 worker 永远收不到新提示词。
    // 取舍：idleSince 只在 app 进程内计时（app 重启后重新计 2 小时），宁可晚重启也不误重启。
    if (s.isWorker && s.occupied && now - since < OCCUPIED_IDLE_RELEASE_MS) return false
    if (this.deps.hasPendingInjection(s.name)) return false
    const typed = this.deps.lastUserInputAt(s.name)
    if (typed !== undefined && now - typed < USER_INPUT_QUIET_MS) return false
    const last = this.lastAuto.get(s.name)
    return last === undefined || now - last >= COOLDOWN_MS
  }

  /** 巡检一轮（定期调用）；返回本轮自动重启的会话角色（最多一个）。 */
  async tick(): Promise<string | undefined> {
    const now = this.now()
    const list = await this.deps.sessions()
    // 记录 idle 起点：不是 idle 就清掉，重新计时。
    for (const s of list) {
      if (s.status === 'idle') {
        if (!this.idleSince.has(s.name)) this.idleSince.set(s.name, now)
      } else this.idleSince.delete(s.name)
    }
    if (!this.deps.enabled() || this.running) return undefined
    const stale = list.filter((s) => s.promptStale)
    if (stale.length === 0) return undefined
    // "triage 排最后"只在符合条件的会话里排序：先找其他角色里现在能重启的；没有，再轮到 triage。
    // 不能按"是否还有落后的其他会话"来决定，否则有任务在身的 worker、离线 / 卡住的会话会一直留在落后列表里，
    // 把 triage 饿死（TK-132）。除 triage 外没有其他角色享有这类特殊排序，不存在别的饿死路径。
    const target =
      stale.find((s) => s.role !== LAST_ROLE && this.eligible(s, now)) ??
      stale.find((s) => s.role === LAST_ROLE && this.eligible(s, now))
    if (!target) return undefined
    this.running = true
    this.lastAuto.set(target.name, now) // 冷却从尝试开始算（失败也不连环重试）
    try {
      const since = this.now()
      await this.deps.restart(target.role)
      this.idleSince.delete(target.name)
      const v = await this.deps.verify?.(target.role, since)
      if (v && !v.ok) {
        const msg = `自动重启 ${target.name} 后会话没有起来：${v.reason}`
        this.deps.logError?.(msg)
        this.deps.onError?.(msg)
        return undefined
      }
      this.deps.log(
        target.isWorker
          ? `已在任务完成后自动重启 ${target.name}：提示词 / 模型 / env / MCP 工具定义等配置已更新（名下没有进行中的任务）`
          : `已自动重启 ${target.name}（提示词或 MCP 工具定义已更新）`
      )
      return target.role
    } catch (e) {
      this.deps.onError?.(`自动重启 ${target.name} 失败：${e instanceof Error ? e.message : String(e)}`)
      return undefined
    } finally {
      this.running = false
    }
  }
}
