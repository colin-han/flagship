import { execFile, type ChildProcess, type ExecFileException } from 'node:child_process'
import { execLabel, recordExecTime } from '../execStats'
import { awakeTimeout } from './awakeClock'

/**
 * 有上限的子进程执行（TK-564）：保证在限定时间内一定返回，不论子进程怎样。
 *
 * 不直接用 `execFile` 的 `timeout`：它到点只发一次 SIGTERM，之后仍要等子进程真正退出才回调——子进程忽略 SIGTERM、
 * 或卡在内核里时永远不回调，等它的轮询 / 派单就此停住，只有重启 app 才恢复。
 * 这里到点先 SIGTERM，仍不退出再 SIGKILL，还不退出就不再等它，直接报超时。
 * `timeout` 只计清醒时长，系统休眠不算（TK-579）。
 */

/** 没有指定 `timeout` 时的上限。 */
export const DEFAULT_EXEC_TIMEOUT_MS = 120_000
/** 会检出文件、提交（带钩子）或联网的 git 子命令：给足时间，中途结束会留下半成品。 */
const SLOW_GIT = new Set(['worktree', 'commit', 'merge', 'checkout', 'switch', 'fetch', 'apply', 'add'])
export const SLOW_EXEC_TIMEOUT_MS = 600_000
export const gitTimeout = (args: readonly string[]): number => (SLOW_GIT.has(args[0] ?? '') ? SLOW_EXEC_TIMEOUT_MS : DEFAULT_EXEC_TIMEOUT_MS)

/** SIGTERM → SIGKILL → 放弃等待，每一步之间的间隔。 */
export const EXEC_KILL_GRACE_MS = 2_000

export interface BoundedExecOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  maxBuffer?: number
  /** 毫秒；缺省 DEFAULT_EXEC_TIMEOUT_MS */
  timeout?: number
  signal?: AbortSignal
  /** 写给子进程 stdin 的内容 */
  input?: string
  /** 仅测试用：缩短 EXEC_KILL_GRACE_MS */
  killGraceMs?: number
}

/** 失败时抛出的错误：与 `promisify(execFile)` 的一致（带 code / signal / killed / stdout / stderr），超时另有 `timedOut`。 */
export interface BoundedExecError<T extends string | Buffer = string> extends Omit<ExecFileException, 'stdout' | 'stderr'> {
  stdout: T
  stderr: T
  timedOut?: boolean
}

export function execBounded(file: string, args: readonly string[], opts: BoundedExecOptions & { encoding: 'buffer' }): Promise<{ stdout: Buffer; stderr: Buffer }>
export function execBounded(file: string, args: readonly string[], opts?: BoundedExecOptions): Promise<{ stdout: string; stderr: string }>
export function execBounded(file: string, args: readonly string[], opts: BoundedExecOptions & { encoding?: 'buffer' } = {}): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const { timeout = DEFAULT_EXEC_TIMEOUT_MS, killGraceMs = EXEC_KILL_GRACE_MS, input, encoding, ...rest } = opts
  const empty = encoding === 'buffer' ? Buffer.alloc(0) : ''
  const started = Date.now()
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    let cancelTimeout = (): void => undefined
    let timedOut = false
    const timeoutError = (): BoundedExecError<string | Buffer> =>
      Object.assign(new Error(`${file} ${args[0] ?? ''} 超过 ${Math.round(timeout / 1000)} 秒没有完成，已放弃`.replace(/\s+/g, ' ')), { killed: true, timedOut: true, signal: 'SIGKILL' as const, stdout: empty, stderr: empty })

    const child: ChildProcess = execFile(file, [...args], { ...rest, encoding: encoding === 'buffer' ? 'buffer' : 'utf8' }, (err, stdout, stderr) => {
      cancelTimeout()
      clearTimeout(timer)
      recordExecTime(execLabel(file, args), Date.now() - started)
      if (timedOut) reject(Object.assign(timeoutError(), { stdout, stderr }))
      else if (err) reject(Object.assign(err, { stdout, stderr }))
      else resolve({ stdout, stderr })
    })
    // 子进程没读完就退出时 stdin 会报 EPIPE：结果以退出码为准，这里不能变成未捕获异常
    child.stdin?.on('error', () => undefined)
    if (input !== undefined) child.stdin?.end(input)

    const kill = (signal: NodeJS.Signals): void => {
      try {
        child.kill(signal)
      } catch {
        // 已退出
      }
    }
    cancelTimeout = awakeTimeout(timeout, () => {
      timedOut = true
      kill('SIGTERM')
      timer = setTimeout(() => {
        kill('SIGKILL')
        // 孙进程还拿着输出管道时，子进程退出了也等不到 close：断开管道
        child.stdout?.destroy()
        child.stderr?.destroy()
        timer = setTimeout(() => {
          child.unref()
          reject(timeoutError())
        }, killGraceMs)
      }, killGraceMs)
    })
  })
}
