import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/** watch 脚本子进程的最小接口（便于测试注入）。 */
export interface ScriptProc {
  readonly pid: number | undefined
  onLine(cb: (line: string) => void): void
  onStderr(cb: (line: string) => void): void
  onExit(cb: (code: number | null, signal: string | null) => void): void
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
      child.once('exit', cb)
      // spawn 本身失败（如 bash 不存在）：只有 error 事件，没有 exit
      child.once('error', () => {
        if (!exited) cb(null, null)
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
