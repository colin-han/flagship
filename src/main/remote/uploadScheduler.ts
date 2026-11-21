/**
 * 快照上传节奏（mobile.md 第 7 节）：
 * - 内容变化后合批 5 秒再传，同时两次上传至少间隔 15 秒；
 * - 没有变化时至少每 60 秒重传一次（心跳）；
 * - 失败指数退避（15 秒起翻倍，上限 5 分钟），成功后复位。
 * 只管"什么时候传"，传什么由 upload 回调决定。时钟与定时器可注入，测试不依赖真实耗时。
 */

export const BATCH_MS = 5_000
export const MIN_INTERVAL_MS = 15_000
export const HEARTBEAT_MS = 60_000
export const MAX_BACKOFF_MS = 5 * 60_000

type Timer = ReturnType<typeof setTimeout>

export interface SchedulerDeps {
  /** 执行一次上传；抛错 / reject 视为失败 */
  upload: () => Promise<void>
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (t: Timer) => void
}

export class UploadScheduler {
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => Timer
  private readonly clearTimer: (t: Timer) => void
  private timer: Timer | undefined
  private lastUpload = -Infinity
  private dirtySince: number | undefined
  private failures = 0
  /** 最近一次上传（无论成败）开始的时间：退避从它算起 */
  private lastAttempt = -Infinity
  private running = false
  private uploading = false
  private stopped = true

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t))
  }

  /** 开始：立即传一次（配对后 / 启动时让手机尽快看到电脑在线）。 */
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.running = true
    this.dirtySince = this.now()
    this.arm(0)
  }

  stop(): void {
    this.stopped = true
    this.running = false
    if (this.timer) this.clearTimer(this.timer)
    this.timer = undefined
  }

  /** 内容变化：合批后上传。 */
  markDirty(): void {
    if (this.stopped) return
    if (this.dirtySince === undefined) this.dirtySince = this.now()
    if (this.uploading || this.failures > 0) return // 正在传 / 退避中：结束后按计划处理
    this.arm(this.nextDelay())
  }

  /** 下一次上传距现在多久：有变化 = max(合批到点, 最小间隔到点)；无变化 = 心跳到点。 */
  private nextDelay(): number {
    const now = this.now()
    if (this.failures > 0) return Math.max(0, this.lastAttempt + Math.min(MIN_INTERVAL_MS * 2 ** (this.failures - 1), MAX_BACKOFF_MS) - now)
    if (this.dirtySince !== undefined) {
      const batchAt = this.lastUpload === -Infinity ? now : this.dirtySince + BATCH_MS
      return Math.max(0, batchAt - now, this.lastUpload + MIN_INTERVAL_MS - now)
    }
    return Math.max(0, this.lastUpload + HEARTBEAT_MS - now)
  }

  private arm(ms: number): void {
    if (this.stopped) return
    if (this.timer) this.clearTimer(this.timer)
    this.timer = this.setTimer(() => {
      this.timer = undefined
      void this.fire()
    }, ms)
  }

  private async fire(): Promise<void> {
    if (this.stopped || this.uploading) return
    this.uploading = true
    const dirtyAt = this.dirtySince
    this.dirtySince = undefined
    // 间隔按上传开始的时间算（上传本身耗时不推迟节奏）
    const startedAt = this.now()
    this.lastAttempt = startedAt
    try {
      await this.deps.upload()
      this.failures = 0
      this.lastUpload = startedAt
    } catch {
      this.failures++
      // 失败：内容仍未送达，保持 dirty
      this.dirtySince ??= dirtyAt ?? this.now()
    } finally {
      this.uploading = false
    }
    if (this.running) this.arm(this.nextDelay())
  }

  /** 连续失败次数（测试 / 界面状态用）。 */
  failureCount(): number {
    return this.failures
  }
}
