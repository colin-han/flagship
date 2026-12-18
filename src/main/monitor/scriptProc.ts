import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

/** watch 脚本子进程的最小接口（便于测试注入）。 */
export interface ScriptProc {
  readonly pid: number | undefined
  onLine(cb: (line: string) => void): void
  onStderr(cb: (line: string) => void): void
  /** `error`：spawn 本身失败（cwd 不存在、bash 不存在等）时的真实原因；此时 code / signal 均为 null */
  onExit(cb: (code: number | null, signal: string | null, error?: string) => void): void
  /** 向整个进程组发信号（脚本及其子进程） */
  kill(signal: NodeJS.Signals): void
}

export interface ScriptSpawnRequest {
  scriptPath: string
  cwd: string
  env: NodeJS.ProcessEnv
}

/** 用 `bash <script>` 启动脚本，独立进程组（detached），逐行读 stdout / stderr。 */
export function spawnScript(req: ScriptSpawnRequest): ScriptProc {
  const child = spawn('bash', [req.scriptPath], { cwd: req.cwd, env: req.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const lines = (stream: NodeJS.ReadableStream | null, cb: (l: string) => void): void => {
    if (stream) createInterface({ input: stream }).on('line', cb)
  }
  let exited = false
  child.once('exit', () => {
    exited = true
  })
  return {
    pid: child.pid,
    onLine: (cb) => lines(child.stdout, cb),
    onStderr: (cb) => lines(child.stderr, cb),
    onExit: (cb) => {
      child.once('exit', (code, signal) => cb(code, signal))
      // spawn 本身失败（cwd 不存在、bash 不存在等）：只有 error 事件，没有 exit。
      // cwd 不存在时 Node 报的也是 `spawn bash ENOENT`，容易误认成 bash 缺失，这里单独点明。
      child.once('error', (e) => {
        if (exited) return
        cb(null, null, !existsSync(req.cwd) ? `cwd 不存在：${req.cwd}` : e.message)
      })
    },
    kill: (signal) => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, signal) // 负 pid：整个进程组
      } catch {
        /* 已退出 */
      }
    }
  }
}
