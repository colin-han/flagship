import type { SessionStatus, Task } from '../shared/types'
import {
  parseQuotaError,
  QUOTA_KIND_LABEL,
  QUOTA_LONG_MS,
  quotaResetText,
  quotaResumeAt,
  type ParsedQuota,
  type QuotaLimit
} from '../shared/quota'
import type { TranscriptApiError } from './session/contextUsage'
import { FLAGSHIP_EVENT } from '../shared/messagePrefix'

/** 限额引擎看到的一个会话（跨项目；profile 键为 `official` 或第三方 profile 名）。 */
export interface QuotaTarget {
  slug: string
  role: string
  name: string
  profile: string
  status: SessionStatus
  sessionId?: string
  cwd?: string
  isWorker: boolean
}

/** 持久化内容：生效中的限额、各账号最近一次解除时间（过滤 transcript 里残留的旧错误）、最近一次通知时间（去重）。 */
export interface QuotaFile {
  limits: QuotaLimit[]
  clearedAt: Record<string, number>
  noticeAt: Record<string, number>
}

export interface QuotaDeps {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (h: unknown) => void
  load: () => Promise<QuotaFile | undefined>
  save: (f: QuotaFile) => Promise<void>
  targets: () => QuotaTarget[]
  /** 读该会话 transcript 末尾最新的 API 错误 */
  readError: (t: QuotaTarget) => Promise<TranscriptApiError | undefined>
  /** 强制休眠（忙碌 / 等待中的会话也休眠）；返回是否成功 */
  hibernate: (t: QuotaTarget, reason: string) => Promise<boolean>
  /** 唤醒因限额休眠的会话（限额状态此时已解除） */
  wake: (t: QuotaTarget) => void
  /** 该会话名下进行中（in_progress / rejected）的任务 */
  activeTasks: (t: QuotaTarget) => Promise<Task[]>
  noteTask: (t: QuotaTarget, taskId: string, note: string) => Promise<void>
  /** 任务释放回 todo（保留分支；note 必填） */
  releaseTask: (t: QuotaTarget, taskId: string, note: string) => Promise<void>
  /** 向 worker 注入「限额已重置，继续 TK-n」 */
  continueTask: (t: QuotaTarget, taskId: string, text: string) => void
  /** 用户通知（时间线 message_to_user 级别） */
  notifyUser: (slug: string, text: string) => Promise<void>
  /** 界面徽标（undefined = 清除） */
  setBadge: (t: QuotaTarget, info: { profile: string; kind: QuotaLimit['kind']; resetAt?: number; text: string } | undefined) => void
  log?: (msg: string) => void
}

/** transcript 里的限额错误超过这么久没更新就不再当作"刚撞到限额"（避免把几天前的旧错误当成现在）。 */
export const QUOTA_RECENT_MS = 30 * 60_000
/** 同一账号"重置时间未知"的限额反复触发时，通知至少隔这么久一次。 */
const NOTICE_GAP_MS = 3 * 3600_000
const ALIVE: ReadonlySet<SessionStatus> = new Set(['busy', 'idle', 'waiting'])

const PROFILE_LABEL = (p: string): string => (p === 'official' ? '官方 Claude 账号' : `profile ${p}`)

/**
 * token 限额处理（TK-224）：限额按"账号"（Model Provider）生效——同一 profile 下所有会话共用一个。
 * 检测到某会话 transcript 最新一条是限额错误 → 该 profile 下所有在跑的会话休眠、派单与自动唤醒跳过；
 * 到 resetAt + 1 分钟（时间未知则每 30 分钟）解除并唤醒，有进行中任务的 worker 注入「继续 TK-n」。
 * 状态持久化，重启后按状态恢复定时。时间、定时器、transcript 与会话操作全部注入，测试不依赖真实耗时。
 */
export class QuotaEngine {
  private readonly limits = new Map<string, QuotaLimit>()
  private clearedAt = new Map<string, number>()
  private noticeAt = new Map<string, number>()
  private readonly timers = new Map<string, unknown>()
  /** 各会话身上当前挂着的徽标属于哪个 profile（slug\0role → profile）：切换 profile 后据此清掉旧徽标（TK-276） */
  private readonly badged = new Map<string, string>()
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: QuotaDeps) {}

  private static keyOf(t: { slug: string; role: string }): string {
    return `${t.slug}\u0000${t.role}`
  }

  /** 设 / 清徽标并记下它属于哪个 profile。 */
  private badge(t: QuotaTarget, info: Parameters<QuotaDeps['setBadge']>[1]): void {
    if (info) this.badged.set(QuotaEngine.keyOf(t), info.profile)
    else this.badged.delete(QuotaEngine.keyOf(t))
    this.deps.setBadge(t, info)
  }

  /**
   * 让每个会话的徽标与它**当前** profile 的限额一致（TK-276）：当前 profile 在限额中 → 挂上它的徽标；没有 → 清掉旧徽标
   * （例如会话从已限额的 glm 切到官方账号后，旧徽标不会再被 glm 的解除清掉）。scan 与会话 profile 变更后都会调用。
   */
  private syncTargetBadge(t: QuotaTarget, lim: QuotaLimit | undefined): void {
    if (lim) this.badge(t, { profile: lim.profile, kind: lim.kind, ...(lim.resetAt !== undefined ? { resetAt: lim.resetAt } : {}), text: lim.text })
    else if (this.badged.has(QuotaEngine.keyOf(t))) this.badge(t, undefined)
  }

  /** 会话 profile 等配置变更后立即同步全部徽标（不用等下一轮巡检）。 */
  syncBadges(): Promise<void> {
    return this.serial(async () => {
      for (const t of this.deps.targets()) this.syncTargetBadge(t, this.limits.get(t.profile))
    })
  }

  /** 串行执行：检测、解除与恢复不并发。 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn)
    this.chain = p.catch(() => undefined)
    return p
  }

  /** 该 profile 当前的限额状态。 */
  limitOf(profile: string): QuotaLimit | undefined {
    return this.limits.get(profile)
  }

  /**
   * 登记一个被限额跳过的自动唤醒（TK-275）：该会话没有因限额休眠（如限额前已空闲休眠），重置时 `lim.sessions` 里没有它，
   * 不登记就没人唤醒。已登记或本来就在 `sessions` 里的忽略；该 profile 没有限额则什么也不做。持久化，重启后仍有效。
   */
  deferWake(profile: string, slug: string, role: string): void {
    const lim = this.limits.get(profile)
    if (!lim) return
    const same = (s: { slug: string; role: string }): boolean => s.slug === slug && s.role === role
    if (lim.sessions.some(same) || (lim.wakeLater ?? []).some(same)) return
    lim.wakeLater = [...(lim.wakeLater ?? []), { slug, role }]
    void this.serial(() => this.persist()).catch((e: unknown) => this.deps.log?.(`登记待唤醒失败：${e instanceof Error ? e.message : String(e)}`))
  }

  /** 全部生效中的限额。 */
  list(): QuotaLimit[] {
    return [...this.limits.values()]
  }

  private async persist(): Promise<void> {
    await this.deps.save({ limits: [...this.limits.values()], clearedAt: Object.fromEntries(this.clearedAt), noticeAt: Object.fromEntries(this.noticeAt) })
  }

  /** 启动时恢复持久化状态与定时；已过期的立即解除。 */
  restore(): Promise<void> {
    return this.serial(async () => {
      const f = await this.deps.load()
      if (!f) return
      this.clearedAt = new Map(Object.entries(f.clearedAt ?? {}))
      this.noticeAt = new Map(Object.entries(f.noticeAt ?? {}))
      for (const l of f.limits ?? []) {
        this.limits.set(l.profile, l)
        this.arm(l)
      }
    })
  }

  private arm(l: QuotaLimit): void {
    const old = this.timers.get(l.profile)
    if (old !== undefined) this.deps.clearTimer(old)
    const ms = Math.max(0, l.resumeAt - this.deps.now())
    this.timers.set(l.profile, this.deps.setTimer(() => void this.resume(l.profile).catch((e: unknown) => this.deps.log?.(`限额解除失败：${e instanceof Error ? e.message : String(e)}`)), ms))
  }

  /** 巡检一轮（随 context 监控约每 15 秒一次）：读各存活会话的 transcript 末尾，发现限额就处理；并把徽标同步给新出现的会话。 */
  scan(): Promise<void> {
    return this.serial(async () => {
      const now = this.deps.now()
      for (const t of this.deps.targets()) {
        const lim = this.limits.get(t.profile)
        this.syncTargetBadge(t, lim)
        if (lim) {
          // 限额期间被手动启动 / 恢复起来的会话：同样休眠，不白白报错
          if (ALIVE.has(t.status) && !lim.sessions.some((s) => s.slug === t.slug && s.role === t.role)) await this.sleepSession(lim, t)
          continue
        }
        if (!ALIVE.has(t.status) || !t.sessionId || !t.cwd) continue
        const err = await this.deps.readError(t)
        if (!err) continue
        const at = err.at ? Date.parse(err.at) : NaN
        if (!Number.isFinite(at) || now - at > QUOTA_RECENT_MS) continue
        if (at <= (this.clearedAt.get(t.profile) ?? 0)) continue // 解除之前的旧错误（唤醒后 transcript 末尾还是它）
        const parsed = parseQuotaError(err.text, now, err.error === 'rate_limit')
        if (!parsed) continue
        if (parsed.resetAt !== undefined && parsed.resetAt <= now) continue // 重置时间已过：只是旧消息
        await this.trigger(t, parsed, err.text)
      }
    })
  }

  private async sleepSession(lim: QuotaLimit, t: QuotaTarget): Promise<boolean> {
    const ok = await this.deps.hibernate(t, `token 限额（${PROFILE_LABEL(lim.profile)}），${quotaResetText(lim.resetAt, this.deps.now())} 后自动恢复`)
    if (ok && !lim.sessions.some((s) => s.slug === t.slug && s.role === t.role)) lim.sessions.push({ slug: t.slug, role: t.role })
    return ok
  }

  private async trigger(source: QuotaTarget, parsed: ParsedQuota, text: string): Promise<void> {
    const now = this.deps.now()
    const profile = source.profile
    const lim: QuotaLimit = { profile, kind: parsed.kind, ...(parsed.resetAt !== undefined ? { resetAt: parsed.resetAt } : {}), text, source: source.name, since: now, resumeAt: quotaResumeAt(parsed.resetAt, now), sessions: [] }
    this.limits.set(profile, lim)
    // 该账号下所有在跑的会话（跨项目）休眠
    const mine = this.deps.targets().filter((t) => t.profile === profile)
    const slept: QuotaTarget[] = []
    for (const t of mine) {
      if (ALIVE.has(t.status) && (await this.sleepSession(lim, t))) slept.push(t)
    }
    // 进行中的任务：保留在原 worker 名下并留进展记录；重置时间太远（> 6 小时，通常是每周限额）则释放给别的账号的 worker 接手
    const long = parsed.resetAt !== undefined && parsed.resetAt - now > QUOTA_LONG_MS
    const label = QUOTA_KIND_LABEL[parsed.kind]
    const when = quotaResetText(parsed.resetAt, now)
    for (const t of mine) {
      if (!t.isWorker) continue
      for (const task of await this.deps.activeTasks(t)) {
        if (long) {
          await this.deps.releaseTask(t, task.id, `${t.name} 达到${label ? ` ${label} ` : ' '}限额（${PROFILE_LABEL(profile)}），${when} 才重置（超过 6 小时），任务释放回 todo、保留分支，由其他账号的 worker 接手`)
        } else {
          await this.deps.noteTask(t, task.id, `${t.name} 达到${label ? ` ${label} ` : ' '}限额（${PROFILE_LABEL(profile)}），${when} 后自动继续`)
        }
      }
    }
    for (const t of mine) this.badge(t, { profile, kind: parsed.kind, ...(parsed.resetAt !== undefined ? { resetAt: parsed.resetAt } : {}), text })
    await this.persist()
    this.arm(lim)
    // 用户只收到一条通知；重置时间未知、反复触发的限额按间隔去重
    const last = this.noticeAt.get(profile)
    if (parsed.resetAt !== undefined || last === undefined || now - last >= NOTICE_GAP_MS) {
      this.noticeAt.set(profile, now)
      await this.persist()
      const msg = `${PROFILE_LABEL(profile)}达到${label ? ` ${label} ` : ' '}限额，${slept.length} 个会话已休眠，${parsed.resetAt !== undefined ? `${when} 自动恢复` : '重置时间未知，每 30 分钟试探性恢复一次'}`
      await this.deps.notifyUser(source.slug, msg)
    }
  }

  /** 解除某账号的限额：唤醒因限额休眠的会话，有进行中任务的 worker 注入「继续 TK-n」。 */
  resume(profile: string): Promise<void> {
    return this.serial(async () => {
      const lim = this.limits.get(profile)
      if (!lim) return
      const t0 = this.timers.get(profile)
      if (t0 !== undefined) this.deps.clearTimer(t0)
      this.timers.delete(profile)
      this.limits.delete(profile)
      this.clearedAt.set(profile, this.deps.now())
      await this.persist()
      const byKey = new Map(this.deps.targets().map((t) => [`${t.slug}\u0000${t.role}`, t]))
      // 按徽标记录的 profile 清（而不是会话当前的 profile）：已切走的会话身上若还留着这个 profile 的徽标，也一并清掉；不会给任何会话新挂徽标
      for (const [key, badgeProfile] of [...this.badged]) {
        if (badgeProfile !== profile) continue
        const t = byKey.get(key)
        if (t) this.badge(t, undefined)
        else this.badged.delete(key)
      }
      for (const s of lim.sessions) {
        const t = byKey.get(`${s.slug}\u0000${s.role}`)
        if (!t) continue // 项目没加载：会话保持休眠，之后按需唤醒
        this.deps.wake(t)
        if (!t.isWorker) continue
        for (const task of await this.deps.activeTasks(t)) {
          this.deps.continueTask(t, task.id, `${FLAGSHIP_EVENT} 限额已重置，继续 ${task.id}`)
        }
      }
      // 限额期间被跳过的自动唤醒（TK-275）：目标会话没有因限额休眠（之前就空闲休眠），不在 sessions 里，这里补唤醒；积压的注入消息随 flush 投递
      for (const s of lim.wakeLater ?? []) {
        if (lim.sessions.some((x) => x.slug === s.slug && x.role === s.role)) continue
        const t = byKey.get(`${s.slug}\u0000${s.role}`)
        if (t) this.deps.wake(t)
      }
    })
  }
}
