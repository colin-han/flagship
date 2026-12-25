/**
 * 子进程创建计数（TK-81）：公司端点安全软件会检查每一次 exec，进程创建频率是性能的关键指标。
 * 各处 `execFile` / `spawn` 前调用 `recordExec(来源标签)`；标签形如 `claude:agents`、`git:status`、`ps`。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface ExecStatsSnapshot {
  /** 统计开始时间（毫秒时间戳） */
  since: number
  total: number
  /** 来源标签 → 次数与总耗时（按次数降序；没测耗时的来源不带 ms） */
  bySource: Array<{ source: string; count: number; ms?: number }>
}

let counts = new Map<string, number>()
let since = Date.now()
/** 日志窗口：每 5 分钟输出并清零，与界面可见的统计（可手动清零）互不影响 */
let logCounts = new Map<string, number>()
let logSince = Date.now()
let times = new Map<string, number>()
let logTimes = new Map<string, number>()
const scope = new AsyncLocalStorage<string>()

/** 在 fn（含它发起的异步调用）里启动的子进程，来源标签前加上功能名，如 `发布判定/git:rev-list`。 */
export function withExecScope<T>(name: string, fn: () => T): T {
  return scope.run(name, fn)
}

const tagged = (source: string): string => {
  const name = scope.getStore()
  return name === undefined ? source : `${name}/${source}`
}

export function recordExec(source: string): void {
  const key = tagged(source)
  counts.set(key, (counts.get(key) ?? 0) + 1)
  logCounts.set(key, (logCounts.get(key) ?? 0) + 1)
}

/** 子进程结束时记耗时（由 execBounded 调用）。 */
export function recordExecTime(source: string, ms: number): void {
  const key = tagged(source)
  times.set(key, (times.get(key) ?? 0) + ms)
  logTimes.set(key, (logTimes.get(key) ?? 0) + ms)
}

const toSnapshot = (m: Map<string, number>, t: Map<string, number>, from: number, now: number): ExecStatsSnapshot & { elapsedMs: number } => {
  const bySource = [...m.entries()]
    .map(([source, count]) => ({ source, count, ...(t.has(source) ? { ms: Math.round(t.get(source) as number) } : {}) }))
    .sort((a, b) => b.count - a.count)
  return { since: from, elapsedMs: now - from, total: bySource.reduce((n, x) => n + x.count, 0), bySource }
}

/** 取出日志窗口的统计并清零。 */
export function takeLogWindow(now: number = Date.now()): ExecStatsSnapshot & { elapsedMs: number } {
  const snap = toSnapshot(logCounts, logTimes, logSince, now)
  logCounts = new Map()
  logTimes = new Map()
  logSince = now
  return snap
}

/** 命令行 → 来源标签：claude 取子命令（agents / stop / -p / 启动），git 取子命令。 */
export function execLabel(cmd: string, args: readonly string[]): string {
  const base = cmd.slice(cmd.lastIndexOf('/') + 1)
  if (base === 'claude') {
    const first = args[0] ?? ''
    return `claude:${first === 'agents' || first === 'stop' || first === 'attach' ? first : first === '-p' ? 'probe' : 'start'}`
  }
  if (base === 'git') {
    const sub = args.find((a, i) => !a.startsWith('-') && (i === 0 || (args[i - 1] !== '-C' && args[i - 1] !== '-c')))
    return `git:${sub ?? ''}`
  }
  return base
}

export function execSnapshot(now: number = Date.now()): ExecStatsSnapshot & { elapsedMs: number } {
  return toSnapshot(counts, times, since, now)
}

/** 清零并重新开始统计；返回清零前的快照。 */
export function resetExecStats(now: number = Date.now()): ExecStatsSnapshot {
  const snap = execSnapshot(now)
  counts = new Map()
  times = new Map()
  since = now
  return snap
}

/** 一行摘要：`近 5 分钟共 N 次：claude:agents×12、git:status×30 …` */
export function formatExecStats(s: ExecStatsSnapshot & { elapsedMs: number }, top = 8): string {
  const min = Math.max(1, Math.round(s.elapsedMs / 60_000))
  const parts = s.bySource.slice(0, top).map((x) => `${x.source}×${x.count}${x.ms === undefined ? '' : `(${(x.ms / 1000).toFixed(1)}s)`}`)
  return `近 ${min} 分钟共创建子进程 ${s.total} 次${parts.length > 0 ? `：${parts.join('、')}` : ''}`
}
