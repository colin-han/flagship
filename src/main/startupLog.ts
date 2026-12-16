import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/** 启动耗时记录（TK-227）：各阶段时间戳与耗时写入 `logs/startup-<时间>.log`，排查“启动慢”直接看这个文件。 */
export interface StartupMarks {
  /** 记一个阶段到达的时间点（距进程启动的毫秒数 + 距上一个点的间隔） */
  mark(label: string): void
  /** 记一段已知耗时（如后台拉起某个会话） */
  span(label: string, ms: number): void
  /** 追加一行（不更新 Δ 时间线；恢复看门狗的现场记录用，TK-24） */
  note?(line: string): void
}

export const STARTUP_LOG_KEEP = 10
const FILE_RE = /^startup-.*\.log$/

const pad = (n: number): string => String(n).padStart(2, '0')

/** `startup-20261120-161722.log`（本地时间） */
export function startupLogName(at: Date): string {
  return `startup-${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}.log`
}

/** 只保留最近 keep 份（文件名含时间，按名排序即按时间）；返回被删除的文件名。 */
export function pruneStartupLogs(dir: string, keep = STARTUP_LOG_KEEP): string[] {
  const files = readdirSync(dir).filter((f) => FILE_RE.test(f)).sort()
  const stale = files.slice(0, Math.max(0, files.length - keep))
  for (const f of stale) rmSync(join(dir, f), { force: true })
  return stale
}

export class StartupLog implements StartupMarks {
  private last: number
  private readonly file: string | undefined
  private readonly now: () => number

  /** t0 = 进程启动时间（毫秒时间戳）；dir 不可写时静默降级为不记录（启动日志不能影响启动）。 */
  constructor(private readonly opts: { dir: string; t0: number; now?: () => number }) {
    this.now = opts.now ?? Date.now
    this.last = opts.t0
    let file: string | undefined
    try {
      mkdirSync(opts.dir, { recursive: true })
      file = join(opts.dir, startupLogName(new Date(opts.t0)))
      appendFileSync(file, `# Flagship 启动耗时（${new Date(opts.t0).toISOString()}）\n# +<距进程启动>ms (Δ<距上一点>ms) <阶段>\n`)
      pruneStartupLogs(opts.dir)
    } catch {
      file = undefined
    }
    this.file = file
  }

  private write(line: string): void {
    if (!this.file) return
    try {
      appendFileSync(this.file, `${line}\n`)
    } catch {
      /* 日志写失败不影响启动 */
    }
  }

  mark(label: string): void {
    const t = this.now()
    this.write(`+${t - this.opts.t0}ms (Δ${t - this.last}ms) ${label}`)
    this.last = t
  }

  note(line: string): void {
    this.write(`+${this.now() - this.opts.t0}ms ${line}`)
  }

  span(label: string, ms: number): void {
    this.write(`+${this.now() - this.opts.t0}ms (用时 ${ms}ms) ${label}`)
  }
}
