import { mkdirSync, writeFileSync } from 'node:fs'
import { appendFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { freemem } from 'node:os'
import { join } from 'node:path'

/** 写心跳的间隔；守护脚本每 15 秒看一次，连续 3 分钟没变化算卡死。 */
export const HEARTBEAT_MS = 10_000
/** 测量事件循环延迟的间隔 */
const LAG_TICK_MS = 1_000
/** 写留痕日志的间隔 */
export const HEALTH_LOG_MS = 60_000
const HEALTH_LOG_MAX_BYTES = 512 * 1024
const SWAP_DIR = '/System/Volumes/VM'

export type HeartbeatState = 'ok' | 'busy' | 'quit'

export const guardDir = (dataDir: string): string => join(dataDir, 'hang-guard')
const heartbeatFile = (dataDir: string): string => join(guardDir(dataDir), 'heartbeat')

export interface HealthMonitorDeps {
  dataDir: string
  /** 正在更新或发布：守护不处理 */
  busy: () => boolean
  /** 打开着的终端数 */
  terminals: () => number
  /** 每次写日志时调用（守护不在了就补一个） */
  onLog?: () => void
  now?: () => number
  pid?: number
  setInterval?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearInterval?: (t: NodeJS.Timeout) => void
  write?: (file: string, text: string) => Promise<void>
}

const mb = (n: number): string => `${Math.round(n / 1024 / 1024)}MB`

/** 交换区大小：读交换文件的大小，不启动进程；读不到返回 undefined。 */
async function swapBytes(): Promise<number | undefined> {
  try {
    const files = (await readdir(SWAP_DIR)).filter((f) => f.startsWith('swapfile'))
    return (await Promise.all(files.map(async (f) => (await stat(join(SWAP_DIR, f))).size))).reduce((a, b) => a + b, 0)
  } catch {
    return undefined
  }
}

/**
 * 主进程健康状况（TK-564）：
 * - 心跳：每 10 秒经异步文件读写更新一次计数，供守护脚本判断主进程是否还在响应；上一次没写完就不再写，
 *   所以事件循环被占住、文件读写整体卡住都会表现为心跳停止；
 * - 留痕：每分钟往 `logs/health.log` 写一行响应延迟、内存、子进程数，超过 512KB 轮转成 `.1`。
 */
export class HealthMonitor {
  private timers: NodeJS.Timeout[] = []
  private beat = 0
  private writing = false
  private logging = false
  private stopped = false
  private lastTick = 0
  private lag = { max: 0, sum: 0, n: 0 }
  private writeMax = 0
  private readonly now: () => number
  private readonly pid: number
  private readonly write: (file: string, text: string) => Promise<void>

  constructor(private readonly deps: HealthMonitorDeps) {
    this.now = deps.now ?? (() => performance.now())
    this.pid = deps.pid ?? process.pid
    this.write = deps.write ?? ((f, t) => writeFile(f, t))
  }

  private line(state: HeartbeatState): string {
    return `${++this.beat} ${this.pid} ${state}\n`
  }

  start(): void {
    const every = this.deps.setInterval ?? ((fn, ms) => setInterval(fn, ms))
    mkdirSync(guardDir(this.deps.dataDir), { recursive: true })
    mkdirSync(join(this.deps.dataDir, 'logs'), { recursive: true })
    writeFileSync(heartbeatFile(this.deps.dataDir), this.line('ok')) // 守护启动前必须已有本进程的心跳
    this.lastTick = this.now()
    this.timers = [every(() => this.tick(), LAG_TICK_MS), every(() => void this.heartbeat(), HEARTBEAT_MS), every(() => void this.log(), HEALTH_LOG_MS)]
  }

  private tick(): void {
    const t = this.now()
    const lag = Math.max(0, t - this.lastTick - LAG_TICK_MS)
    this.lastTick = t
    this.lag = { max: Math.max(this.lag.max, lag), sum: this.lag.sum + lag, n: this.lag.n + 1 }
  }

  async heartbeat(): Promise<void> {
    if (this.writing || this.stopped) return
    this.writing = true
    const t0 = this.now()
    try {
      await this.write(heartbeatFile(this.deps.dataDir), this.line(this.deps.busy() ? 'busy' : 'ok'))
    } catch {
      // 写不了（磁盘满等）：下次再试
    } finally {
      this.writing = false
      this.writeMax = Math.max(this.writeMax, this.now() - t0)
      // 退出时正好有一次写入在途：它可能盖掉 quit，补写一次
      if (this.stopped) this.writeQuit()
    }
  }

  /** 系统刚唤醒：休眠的时长不算响应延迟。 */
  noteWake(): void {
    this.lastTick = this.now()
  }

  async log(): Promise<void> {
    this.deps.onLog?.()
    if (this.logging || this.stopped) return
    this.logging = true
    try {
      const { max, sum, n } = this.lag
      const writeMax = this.writeMax
      this.lag = { max: 0, sum: 0, n: 0 }
      this.writeMax = 0
      const mem = process.memoryUsage()
      const children = process.getActiveResourcesInfo().filter((r) => r === 'ProcessWrap').length
      const swap = await swapBytes()
      const text = [
        new Date().toISOString(),
        `lagMax=${Math.round(max)}ms`,
        `lagAvg=${n ? Math.round(sum / n) : 0}ms`,
        `write=${Math.round(writeMax)}ms`,
        `rss=${mb(mem.rss)}`,
        `heap=${mb(mem.heapUsed)}`,
        `free=${mb(freemem())}`,
        `swap=${swap === undefined ? '?' : mb(swap)}`,
        `children=${children}`,
        `terminals=${this.deps.terminals()}`
      ].join(' ')
      const file = join(this.deps.dataDir, 'logs', 'health.log')
      const size = await stat(file).then((s) => s.size, () => 0)
      if (size > HEALTH_LOG_MAX_BYTES) await rename(file, `${file}.1`)
      await appendFile(file, `${text}\n`)
    } catch {
      // 日志写不了就算了
    } finally {
      this.logging = false
    }
  }

  private writeQuit(): void {
    try {
      writeFileSync(heartbeatFile(this.deps.dataDir), this.line('quit'))
    } catch {
      // 写不了：主进程退出后守护也会自己结束
    }
  }

  /** 正常退出：告诉守护不要处理。 */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    for (const t of this.timers) (this.deps.clearInterval ?? clearInterval)(t)
    this.timers = []
    this.writeQuit()
  }
}
