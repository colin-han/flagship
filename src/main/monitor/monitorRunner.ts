import type { MonitorBatch, MonitorStatus, MonitorRunState } from '../../shared/monitor'
import type { ScriptProc, ScriptSpawnRequest } from './scriptProc'

export type Batch = MonitorBatch
export type RunState = MonitorRunState
export type { MonitorStatus }

/** 脚本异常退出后的重启退避：5s → 30s → 2min → 10min。 */
export const RESTART_BACKOFF_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000]
/** 连续失败这么多次后停住并告警。 */
export const MAX_FAILURES = 5
/** 脚本运行超过这么久才退出，不算"失败"（重置连续失败计数）。 */
export const STABLE_RUN_MS = 60_000
/** Monitor 忙（或已有排队注入）时，隔多久再检查能否注入。 */
export const BUSY_RETRY_MS = 10_000
/** 记住最近的批次数（供界面查看）。 */
export const RECENT_BATCHES = 10
/** 保留的 stderr 末尾行数。 */
const STDERR_KEEP = 5

export interface MonitorThrottle {
  debounceSec: number
  minIntervalSec: number
  maxBatchLines: number
}

export interface MonitorRuntimeConfig extends MonitorThrottle {
  /** 对外标识 `M-n（显示名）`，批次头的前缀 */
  label: string
  /** 处理要求版本号 v<n>（处理要求全文已并入 Monitor 的系统提示词，批次头只写版本号，D-82 q4） */
  instructionsVersion: number
}

export interface MonitorRunnerDeps {
  /** 启动脚本；返回 undefined 表示条件不满足（如还没有 worktree） */
  spawn: (name: string) => Promise<ScriptProc | undefined>
  /** 当前配置（节流参数与处理要求；每次发批次时现读，改动即时生效） */
  config: (name: string) => Promise<MonitorRuntimeConfig>
  /** Monitor 会话空闲且没有排队中的注入 */
  canInject: (name: string) => boolean
  inject: (name: string, text: string) => void
  /** 时间线事件 */
  event: (name: string, text: string, level: 'info' | 'error') => void
  /** 连续失败停住 / 严重告警 */
  alert: (name: string, text: string) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

export type { ScriptSpawnRequest }

interface Run {
  proc?: ScriptProc
  state: RunState
  startedAt?: number
  failures: number
  lastError?: string
  restartAt?: number
  restartTimer?: unknown
  fireTimer?: unknown
  /** 每次启动自增，使过期的回调失效 */
  gen: number
  buf: { ts: number; line: string }[]
  omitted: number
  firstLineAt?: number
  lastBatchAt?: number
  batchNo: number
  recent: Batch[]
  stderr: string[]
  /** 最近一次读到的 maxBatchLines（逐行裁剪缓冲用，避免每行读配置） */
  maxLines: number
}

const pad = (n: number): string => String(n).padStart(2, '0')
const clock = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * watch 脚本的常驻运行与输出分批（TK-120）：每个 Monitor 一个脚本进程（独立进程组），逐行读 stdout，
 * 首行到达后等 debounce 合批、两批至少隔 minInterval、超过 maxBatchLines 只留最新的；Monitor 忙时合并到下一批，不打断；
 * 脚本退出按 5s → 30s → 2min → 10min 退避重启，连续失败 5 次停住并告警。
 */
export class MonitorRunner {
  private readonly runs = new Map<string, Run>()

  constructor(private readonly deps: MonitorRunnerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }
  private setTimer(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((f, t) => setTimeout(f, t)))(fn, ms)
  }
  private clearTimer(t: unknown): void {
    if (t !== undefined) (this.deps.clearTimer ?? ((x) => clearTimeout(x as ReturnType<typeof setTimeout>)))(t)
  }

  status(name: string): MonitorStatus {
    const r = this.runs.get(name)
    if (!r) return { state: 'stopped', failures: 0, buffered: 0, batches: 0 }
    return {
      state: r.state,
      ...(r.proc?.pid !== undefined ? { pid: r.proc.pid } : {}),
      ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
      failures: r.failures,
      ...(r.lastError ? { lastError: r.lastError } : {}),
      ...(r.restartAt !== undefined && r.state === 'backoff' ? { restartAt: r.restartAt } : {}),
      buffered: r.buf.length + r.omitted,
      batches: r.batchNo,
      ...(r.lastBatchAt !== undefined ? { lastBatchAt: r.lastBatchAt } : {})
    }
  }

  recentBatches(name: string): Batch[] {
    return [...(this.runs.get(name)?.recent ?? [])]
  }

  isRunning(name: string): boolean {
    const s = this.runs.get(name)?.state
    return s === 'starting' || s === 'running' || s === 'backoff'
  }

  /** 启动（幂等）：已在运行 / 退避中则忽略；曾"失败停住"的会重新开始计数。 */
  async start(name: string): Promise<void> {
    const cur = this.runs.get(name)
    if (cur && (cur.state === 'starting' || cur.state === 'running' || cur.state === 'backoff')) return
    const run: Run = cur ?? { state: 'stopped', failures: 0, gen: 0, buf: [], omitted: 0, batchNo: 0, recent: [], stderr: [], maxLines: 500 }
    run.failures = 0
    run.lastError = undefined
    this.runs.set(name, run)
    await this.launch(name, run)
  }

  private async launch(name: string, run: Run): Promise<void> {
    const gen = ++run.gen
    run.state = 'starting'
    run.restartAt = undefined
    let proc: ScriptProc | undefined
    try {
      proc = await this.deps.spawn(name)
    } catch (e) {
      if (run.gen !== gen) return
      run.failures++
      this.failed(name, run, `启动脚本失败：${e instanceof Error ? e.message : String(e)}`)
      return
    }
    if (run.gen !== gen) {
      proc?.kill('SIGTERM') // 启动期间被 stop / restart
      return
    }
    if (!proc) {
      run.state = 'stopped'
      return
    }
    run.proc = proc
    run.state = 'running'
    run.startedAt = this.now()
    run.stderr = []
    proc.onLine((line) => {
      if (run.gen === gen) this.onLine(name, run, line)
    })
    proc.onStderr((line) => {
      if (run.gen !== gen) return
      run.stderr.push(line)
      if (run.stderr.length > STDERR_KEEP) run.stderr.shift()
    })
    proc.onExit((code, signal, error) => {
      if (run.gen !== gen) return
      this.onExit(name, run, code, signal, error)
    })
  }

  private onExit(name: string, run: Run, code: number | null, signal: string | null, error?: string): void {
    const ranMs = run.startedAt === undefined ? 0 : this.now() - run.startedAt
    run.proc = undefined
    const why = error ? `启动失败：${error}` : signal ? `被信号 ${signal} 终止` : `退出码 ${code ?? '未知'}`
    const tail = run.stderr.length > 0 ? `；stderr：${run.stderr.join(' ⏎ ').slice(-300)}` : ''
    run.failures = ranMs >= STABLE_RUN_MS ? 0 : run.failures + 1
    this.failed(name, run, `脚本${why}（运行 ${Math.round(ranMs / 1000)}s）${tail}`)
  }

  /** 脚本已不在运行：按失败次数决定退避重启或停住。 */
  private failed(name: string, run: Run, reason: string): void {
    run.lastError = reason
    if (run.failures >= MAX_FAILURES) {
      run.state = 'failed'
      this.deps.event(name, `monitor ${name} 连续失败 ${run.failures} 次，已停止重启：${reason}`, 'error')
      this.deps.alert(name, `monitor ${name} 的脚本连续失败 ${run.failures} 次，已停止重启：${reason}。修复脚本后在界面点"重启脚本"`)
      return
    }
    const delay = RESTART_BACKOFF_MS[Math.min(Math.max(run.failures, 1) - 1, RESTART_BACKOFF_MS.length - 1)]
    run.state = 'backoff'
    run.restartAt = this.now() + delay
    this.deps.event(name, `monitor ${name}：${reason}，${Math.round(delay / 1000)} 秒后重启（连续失败 ${run.failures} 次）`, 'info')
    this.clearTimer(run.restartTimer)
    const gen = run.gen
    run.restartTimer = this.setTimer(() => {
      run.restartTimer = undefined
      if (run.gen !== gen || run.state !== 'backoff') return
      void this.launch(name, run)
    }, delay)
  }

  // ---- 节流合批 ----

  private onLine(name: string, run: Run, line: string): void {
    if (line.trim() === '') return
    const ts = this.now()
    run.buf.push({ ts, line })
    run.firstLineAt ??= ts
    this.trim(run)
    if (run.fireTimer === undefined) void this.schedule(name, run)
  }

  /** 缓冲不无限增长：按当前 maxBatchLines 只留最新的，其余计入 omitted。 */
  private trim(run: Run): void {
    if (run.buf.length <= run.maxLines) return
    const drop = run.buf.length - run.maxLines
    run.buf.splice(0, drop)
    run.omitted += drop
  }

  private async safeConfig(name: string): Promise<MonitorRuntimeConfig | undefined> {
    try {
      const cfg = await this.deps.config(name)
      const run = this.runs.get(name)
      if (run) run.maxLines = cfg.maxBatchLines
      return cfg
    } catch (e) {
      this.deps.event(name, `monitor ${name} 读取配置失败：${e instanceof Error ? e.message : String(e)}`, 'error')
      return undefined
    }
  }

  private async schedule(name: string, run: Run): Promise<void> {
    const cfg = await this.safeConfig(name)
    if (!cfg || run.fireTimer !== undefined || run.buf.length === 0) return
    const first = run.firstLineAt ?? this.now()
    const due = Math.max(first + cfg.debounceSec * 1000, (run.lastBatchAt ?? -Infinity) + cfg.minIntervalSec * 1000)
    this.arm(name, run, Math.max(0, due - this.now()))
  }

  private arm(name: string, run: Run, ms: number): void {
    run.fireTimer = this.setTimer(() => {
      run.fireTimer = undefined
      if (run.state === 'stopped') return
      void this.fire(name, run)
    }, ms)
  }

  private async fire(name: string, run: Run): Promise<void> {
    if (run.buf.length === 0 && run.omitted === 0) {
      run.firstLineAt = undefined
      return
    }
    if (!this.deps.canInject(name)) {
      this.arm(name, run, BUSY_RETRY_MS) // 忙：继续攒，合并到下一批，不打断
      return
    }
    const cfg = await this.safeConfig(name)
    if (!cfg) return this.arm(name, run, BUSY_RETRY_MS)
    const total = run.buf.length
    const keep = run.buf.length > cfg.maxBatchLines ? run.buf.slice(-cfg.maxBatchLines) : run.buf
    const omitted = run.omitted + (total - keep.length)
    const from = run.buf[0]?.ts ?? this.now()
    const to = run.buf[run.buf.length - 1]?.ts ?? this.now()
    const n = ++run.batchNo
    const head = `[${cfg.label}] 批次 #${n} ${clock(from)}–${clock(to)}（${keep.length} 行${omitted > 0 ? `，省略更早的 ${omitted} 行` : ''}）`
    const text = `${head}\n处理要求 v${cfg.instructionsVersion}\n输出：\n\`\`\`\n${keep.map((b) => b.line).join('\n')}\n\`\`\``
    run.buf = []
    run.omitted = 0
    run.firstLineAt = undefined
    run.lastBatchAt = this.now()
    run.recent.push({ n, at: run.lastBatchAt, from, to, lines: keep.length, omitted, text })
    if (run.recent.length > RECENT_BATCHES) run.recent.shift()
    this.deps.inject(name, text)
  }

  // ---- 停止 / 重启 ----

  /** 取消计时器、作废过期回调，并取下当前进程（不发信号）。 */
  private detach(run: Run): ScriptProc | undefined {
    run.gen++
    this.clearTimer(run.restartTimer)
    this.clearTimer(run.fireTimer)
    run.restartTimer = undefined
    run.fireTimer = undefined
    const proc = run.proc
    run.proc = undefined
    return proc
  }

  private halt(run: Run): void {
    const proc = this.detach(run)
    if (proc) {
      proc.kill('SIGTERM')
      // 脚本可能忽略 SIGTERM：宽限后补 SIGKILL（进程组）
      const t = this.setTimer(() => proc.kill('SIGKILL'), 3000)
      ;(t as { unref?: () => void } | undefined)?.unref?.()
    }
  }

  /** 停止脚本（进程组）；缓冲的输出丢弃。 */
  stop(name: string): void {
    const run = this.runs.get(name)
    if (!run) return
    this.halt(run)
    run.state = 'stopped'
    run.buf = []
    run.omitted = 0
    run.firstLineAt = undefined
  }

  /** 重启脚本（改了脚本 / 用户点重启）：失败计数清零。 */
  async restart(name: string): Promise<void> {
    this.stop(name)
    await this.start(name)
  }

  /** 停下脚本但保留还没发出的输出（换运行目录时用，TK-660）；返回原来是否在运行。 */
  pause(name: string): boolean {
    const run = this.runs.get(name)
    if (!run || !this.isRunning(name)) return false
    this.halt(run)
    run.state = 'stopped'
    return true
  }

  /** `pause` 之后重新启动，保留的输出照常合批发出；返回脚本是否起来了。 */
  async resume(name: string): Promise<boolean> {
    await this.start(name)
    const run = this.runs.get(name)
    if (!run) return false
    if (run.buf.length > 0 && run.fireTimer === undefined) await this.schedule(name, run)
    return run.state === 'running'
  }

  /** 停止全部（项目关闭）：先 SIGTERM，宽限后补 SIGKILL。 */
  stopAll(): void {
    for (const name of this.runs.keys()) this.stop(name)
  }

  /**
   * app 退出时停止全部：不等宽限，直接 SIGTERM 后 SIGKILL 整个进程组。
   * 退出后宽限计时器不会再执行，忽略 SIGTERM 的脚本会留下来（TK-671）。
   */
  stopAllForExit(): void {
    for (const run of this.runs.values()) {
      const proc = this.detach(run)
      run.state = 'stopped'
      run.buf = []
      run.omitted = 0
      run.firstLineAt = undefined
      proc?.kill('SIGTERM')
      proc?.kill('SIGKILL')
    }
  }
}
