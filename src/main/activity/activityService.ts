import type { SessionActivity } from '../../shared/types'
import type { Activity } from './extract'
import { cleanSummary, type Summarize, type SummaryUsage } from './summarizer'

/**
 * 「正在做什么」的调度（TK-540 / D-118）：只决定何时调用、结果用不用；读记录、调模型、写界面都由依赖注入。
 * 规则：刚变忙约 15 秒后第一次；之后有新活动时每个成员最多每分钟一次；不忙不调用，返回时已不忙就丢弃；
 * 全 app 同时最多 2 个；失败后至少等 5 分钟；账号限额、断网、开关关闭时不调用。
 * 项目没有主窗口时不调用、丢弃在途结果；窗口重新打开后，上次总结之后有新活动的忙碌成员立即总结一次
 * （不受 15 秒与每分钟一次限制），过时的旧总结先清掉。
 */

export const FIRST_DELAY_MS = 15_000
export const MIN_INTERVAL_MS = 60_000
export const FAILURE_BACKOFF_MS = 5 * 60_000
export const MAX_CONCURRENT = 2
export const ACTIVITY_TICK_MS = 5_000

export interface ActivityMember {
  slug: string
  /** 会话名（全 app 唯一） */
  name: string
  busy: boolean
  /** 项目的主窗口是否开着（最小化 / 被挡住也算开着） */
  windowOpen: boolean
  cwd: string
  sessionId?: string
}

export interface ActivityDeps {
  now: () => number
  enabled: () => boolean
  online: () => boolean
  /** 官方账号是否正在限额 */
  limited: () => boolean
  /** 已激活项目里的全部成员（含主窗口已关的） */
  members: () => ActivityMember[]
  read: (cwd: string, sessionId: string) => Promise<Activity | undefined>
  summarize: Summarize
  publish: (slug: string, name: string, activity: SessionActivity | undefined) => void
  record: (slug: string, usage: SummaryUsage, at: number) => void
  log?: (message: string) => void
}

interface State {
  busySince?: number
  lastCallAt?: number
  marker?: string
  failedUntil?: number
  running?: AbortController
  /** 上一轮主窗口是关着的 */
  closed?: boolean
  /** 窗口刚重新打开，还没确认旧总结是否过时 / 还没重新总结 */
  reopened?: boolean
  checking?: boolean
}

export class ActivityService {
  private readonly states = new Map<string, State>()
  private active = 0

  constructor(private readonly d: ActivityDeps) {}

  /** 跑一轮；返回本轮发起的调用全部结束的 Promise（测试用，定时器忽略它）。 */
  tick(): Promise<void> {
    const now = this.d.now()
    const enabled = this.d.enabled()
    const members = this.d.members()
    const seen = new Set<string>()
    const started: Array<Promise<void>> = []
    const blocked = !this.d.online() || this.d.limited()
    const due: Array<{ m: ActivityMember; st: State }> = []
    for (const m of members) {
      seen.add(m.name)
      let st = this.states.get(m.name)
      if (!st) this.states.set(m.name, (st = {}))
      if (!m.busy || !enabled) {
        this.reset(m, st)
        continue
      }
      st.busySince ??= now
      if (!m.windowOpen) {
        st.closed = true
        st.reopened = false
        continue
      }
      if (st.closed) {
        st.closed = false
        st.reopened = true
      }
      if (st.running || m.sessionId === undefined) continue
      const backingOff = st.failedUntil !== undefined && now < st.failedUntil
      const paced = !st.reopened && (now - st.busySince < FIRST_DELAY_MS || (st.lastCallAt !== undefined && now - st.lastCallAt < MIN_INTERVAL_MS))
      if (blocked || backingOff || paced) {
        if (st.reopened && !st.checking) started.push(this.dropStale(m, st))
        continue
      }
      due.push({ m, st })
    }
    // 窗口刚重开的优先，其次等得最久的
    due.sort((a, b) => Number(b.st.reopened ?? false) - Number(a.st.reopened ?? false) || (a.st.lastCallAt ?? 0) - (b.st.lastCallAt ?? 0))
    for (const { m, st } of due) {
      if (this.active < MAX_CONCURRENT) started.push(this.run(m, st))
      else if (st.reopened && !st.checking) started.push(this.dropStale(m, st))
    }
    for (const [name, st] of this.states) {
      if (seen.has(name)) continue
      st.running?.abort()
      this.states.delete(name)
    }
    return Promise.all(started).then(() => undefined)
  }

  stop(): void {
    for (const st of this.states.values()) st.running?.abort()
    this.states.clear()
  }

  /** 不忙 / 开关关闭：结束在途调用、清掉显示；保留上次调用时间（一分钟上限跨空闲仍然有效）。 */
  private reset(m: ActivityMember, st: State): void {
    st.running?.abort()
    st.running = undefined
    delete st.busySince
    delete st.marker
    delete st.closed
    delete st.reopened
    this.d.publish(m.slug, m.name, undefined)
  }

  /** 窗口重开但暂时不能调用：有新活动就清掉过时的旧总结（仍等着重新总结）；没有新活动则沿用。 */
  private async dropStale(m: ActivityMember, st: State): Promise<void> {
    st.checking = true
    try {
      const activity = await this.d.read(m.cwd, m.sessionId as string)
      if (!activity || activity.marker === st.marker) st.reopened = false
      else this.d.publish(m.slug, m.name, undefined)
    } catch (e) {
      this.d.log?.(`[活动总结] 读取 ${m.name} 的记录失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      st.checking = false
    }
  }

  private async run(m: ActivityMember, st: State): Promise<void> {
    const controller = new AbortController()
    st.running = controller
    this.active++
    try {
      const activity = await this.d.read(m.cwd, m.sessionId as string)
      if (controller.signal.aborted) return
      const reopened = st.reopened
      st.reopened = false
      if (!activity || activity.marker === st.marker) return
      if (reopened) this.d.publish(m.slug, m.name, undefined)
      st.lastCallAt = this.d.now()
      const result = await this.d.summarize(activity.lines, controller.signal)
      if (result.usage) this.d.record(m.slug, result.usage, this.d.now())
      // 返回时已经不忙 / 开关已关 / 窗口已关 / 会话已移除：丢弃（费用照记）
      if (controller.signal.aborted || !this.d.enabled() || !this.d.members().some((x) => x.name === m.name && x.busy && x.windowOpen)) return
      st.marker = activity.marker
      delete st.failedUntil
      const text = cleanSummary(result.text)
      this.d.publish(m.slug, m.name, text === undefined ? undefined : { text, at: this.d.now() })
    } catch (e) {
      if (controller.signal.aborted) return
      st.failedUntil = this.d.now() + FAILURE_BACKOFF_MS
      this.d.log?.(`[活动总结] ${m.name} 失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      this.active--
      if (st.running === controller) st.running = undefined
    }
  }
}
