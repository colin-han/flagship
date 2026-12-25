/**
 * 超时只计清醒时长（TK-579）。
 *
 * macOS 上没有可用的“休眠时不走”的时钟：libuv 的单调时钟（`process.hrtime` / `performance.now`、定时器）
 * 用的是含休眠的 `mach_continuous_time`，定时器一醒来就到期，与墙钟之差恒为 0。
 * 这里改用心跳：清醒时短定时器按时触发，两次触发之间突然隔了很久，多出来的部分就是休眠。
 */

/** 心跳间隔，也是一次短暂唤醒（DarkWake）最多计入的清醒时长。 */
export const AWAKE_BEAT_MS = 1_000
/** 间隔超出预期这么多才算休眠：机器忙时定时器迟到几秒是正常的。 */
const SLEEP_SLACK_MS = 5_000
/** 保留的休眠区间数：休眠时 DarkWake 很频繁（约半分钟一次），要够记几个晚上。 */
const MAX_SLEEPS = 5_000

/** 清醒时长累计到 ms 时回调一次；返回取消函数。 */
export function awakeTimeout(ms: number, onTimeout: () => void): () => void {
  let left = ms
  let timer: NodeJS.Timeout
  const arm = (): void => {
    const step = Math.min(left, AWAKE_BEAT_MS)
    const from = Date.now()
    timer = setTimeout(() => {
      const elapsed = Date.now() - from
      // 跨过了休眠（或墙钟被往回调）：只计这一步本应走的时长
      left -= elapsed < 0 || elapsed > step + SLEEP_SLACK_MS ? step : elapsed
      if (left > 0) arm()
      else onTimeout()
    }, step)
  }
  arm()
  return () => clearTimeout(timer)
}

/**
 * 休眠账本：记下墙钟上的休眠区间，给“某个时间点以来已经多久”的判断扣除。
 * 心跳在第一次 `observe` / `start` 之后才检测；没启动时只扣 `noteSleep` 记下的。
 */
export class SleepLedger {
  /** [起, 止]（墙钟毫秒，按起点排序、已合并重叠） */
  private sleeps: Array<[number, number]> = []
  private lastBeat: number | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly clock: () => number = Date.now) {}

  start(): void {
    this.observe()
    this.timer ??= setInterval(() => this.observe(), AWAKE_BEAT_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  observe(): void {
    const now = this.clock()
    if (this.lastBeat !== undefined && now - this.lastBeat > AWAKE_BEAT_MS + SLEEP_SLACK_MS) this.add(this.lastBeat + AWAKE_BEAT_MS, now)
    this.lastBeat = now
  }

  /** 记一段刚结束的系统休眠（如 powerMonitor resume 报告的时长）。 */
  noteSleep(sleptMs: number): void {
    const now = this.clock()
    this.add(now - sleptMs, now)
  }

  /** 从 since 到 now 实际清醒的毫秒数。 */
  awake(since: number, now: number = this.clock()): number {
    // 醒来后到期的定时器可能比心跳先跑：查询时先记一次
    if (this.lastBeat !== undefined) this.observe()
    let slept = 0
    for (const [a, b] of this.sleeps) slept += Math.max(0, Math.min(b, now) - Math.max(a, since))
    return Math.max(0, now - since - slept)
  }

  private add(from: number, to: number): void {
    if (!(to > from)) return
    const all = [...this.sleeps, [from, to] as [number, number]].sort((a, b) => a[0] - b[0])
    const merged: Array<[number, number]> = []
    for (const iv of all) {
      const last = merged[merged.length - 1]
      if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1])
      else merged.push([iv[0], iv[1]])
    }
    this.sleeps = merged.slice(-MAX_SLEEPS)
  }
}
