import { QUOTA_USAGE_MIN_INTERVAL_MS, sanitizeReason, toRemoteQuota, type QuotaReading, type QuotaUsage, type QuotaUsageLimit, type QuotaUsageProvider, type RemoteQuota } from '../shared/quotaUsage'

export interface QuotaUsageDeps {
  /** 数据来源；没有接入时为 undefined（显示「额度未接入」，取不到时退回限额事件） */
  provider?: QuotaUsageProvider
  now: () => number
  /** 官方账号当前的限额事件（TK-224）；没有限额返回 undefined */
  officialLimit: () => QuotaUsageLimit | undefined
  /** 读数变化时通知（总览窗口据此推送） */
  onChange?: () => void
  /** 日志（只会收到已去掉凭据特征的文本） */
  log?: (message: string) => void
  /** 最小读取间隔，缺省 5 分钟 */
  minIntervalMs?: number
}

/**
 * Claude 额度读数（TK-266）：把可插拔的 {@link QuotaUsageProvider} 包成「节流 + 失败退回」的只读服务。
 * - 每 5 分钟最多读一次（注入时钟）；并发的 refresh 共用同一次读取；
 * - 失败只记录（已去掉凭据特征的）原因，不抛异常；失败后不继续展示过期数字，退回限额事件；
 * - 对外只有数字与说明文字，凭据从不进入这里（provider 自己负责）。
 */
export class QuotaUsageService {
  private good: { reading: QuotaReading; at: number } | undefined
  private failure: { error: string; at: number } | undefined
  private lastAttemptAt: number | undefined
  private inflight: Promise<void> | undefined

  constructor(private readonly d: QuotaUsageDeps) {}

  private get minInterval(): number {
    return this.d.minIntervalMs ?? QUOTA_USAGE_MIN_INTERVAL_MS
  }

  /** 当前读数（不触发读取）。 */
  get(): QuotaUsage {
    const now = this.d.now()
    const source = this.d.provider?.name ?? 'none'
    if (this.good) return { ...this.good.reading, updatedAt: new Date(this.good.at).toISOString(), source }
    const limit = this.d.officialLimit()
    const updatedAt = new Date(this.failure?.at ?? now).toISOString()
    return {
      updatedAt,
      source: limit ? 'limit-event' : source,
      ...(this.failure ? { error: this.failure.error } : {}),
      ...(limit ? { limited: limit } : {})
    }
  }

  /** 给手机快照的数字（没有数字返回 undefined）。 */
  remote(): RemoteQuota | undefined {
    return toRemoteQuota(this.get())
  }

  /** 需要时读取一次：距上次尝试不足最小间隔（含失败的尝试）就什么也不做。没有 provider 直接返回。 */
  refresh(): Promise<void> {
    const provider = this.d.provider
    if (!provider) return Promise.resolve()
    if (this.inflight) return this.inflight
    const now = this.d.now()
    if (this.lastAttemptAt !== undefined && now - this.lastAttemptAt < this.minInterval) return Promise.resolve()
    this.lastAttemptAt = now
    this.inflight = (async () => {
      try {
        const reading = await provider.read()
        if (!reading.fiveHour && !reading.weekly) throw new Error('响应里没有额度数据')
        this.good = { reading, at: this.d.now() }
        this.failure = undefined
      } catch (e) {
        const error = sanitizeReason(e instanceof Error ? e.message : String(e)) || '读取失败'
        this.good = undefined
        this.failure = { error, at: this.d.now() }
        this.d.log?.(`读取 Claude 额度失败（${provider.name}）：${error}`)
      } finally {
        this.inflight = undefined
        this.d.onChange?.()
      }
    })()
    return this.inflight
  }
}
