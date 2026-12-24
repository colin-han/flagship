import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import type { MutexCheckResult } from '../../shared/mutexResources'
import { cleanBody } from '../../shared/externalMessages'
import { cleanEnv } from '../session/modelProvider'

export const MUTEX_CHECK_TIMEOUT_MS = 10_000
/** 只读输出开头这么多字节：说明只取第一行 */
const OUTPUT_MAX = 8 * 1024
export const CHECK_DETAIL_MAX = 200

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

/** 命令输出 → 占用说明：第一个非空行，去掉终端转义与控制字符，限长 */
export function firstLine(output: string): string {
  const line = cleanBody(output.replace(ANSI_RE, ''))
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find((l) => l !== '')
  const chars = [...(line ?? '')]
  return chars.length > CHECK_DETAIL_MAX ? `${chars.slice(0, CHECK_DETAIL_MAX).join('')}…` : chars.join('')
}

/**
 * 运行占用检查命令（用户在设置页填写）：退出码 0 = 空闲、1 = 占用（输出第一行作说明）、其他 / 超时 = 检查失败。
 * 环境只保留 cleanEnv 的最小集合（不带会话密钥）；独立进程组，超时连同它启动的子进程一起结束。
 */
export function runMutexCheck(command: string, opts: { baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<MutexCheckResult> {
  const timeoutMs = opts.timeoutMs ?? MUTEX_CHECK_TIMEOUT_MS
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', ['-c', command], { cwd: homedir(), env: cleanEnv(opts.baseEnv ?? process.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let stdout = ''
    let stderr = ''
    let done = false
    let exitTimer: ReturnType<typeof setTimeout> | undefined
    const killGroup = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // 进程组已经不在了
      }
    }
    const finish = (r: MutexCheckResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (exitTimer) clearTimeout(exitTimer)
      child.stdout.destroy()
      child.stderr.destroy()
      resolve(r)
    }
    const byCode = (code: number | null, signal: NodeJS.Signals | null): void => {
      const out = firstLine(stdout)
      if (code === 0) return finish({ status: 'idle' })
      if (code === 1) return finish({ status: 'busy', ...(out ? { detail: out } : {}) })
      const why = code === null ? `被信号 ${signal ?? '?'} 结束` : `退出码 ${code}`
      const err = firstLine(stderr) || out
      finish({ status: 'failed', detail: err ? `${why}：${err}` : why })
    }
    const timer = setTimeout(() => {
      killGroup()
      finish({ status: 'failed', detail: `超过 ${Math.round(timeoutMs / 1000)} 秒没有结束` })
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (d: string) => void (stdout.length < OUTPUT_MAX && (stdout += d.slice(0, OUTPUT_MAX))))
    child.stderr.setEncoding('utf8').on('data', (d: string) => void (stderr.length < OUTPUT_MAX && (stderr += d.slice(0, OUTPUT_MAX))))
    child.on('error', (e) => finish({ status: 'failed', detail: firstLine(e.message) }))
    // 命令留下的后台子进程可能一直占着输出管道：退出后最多再等一小会儿读完输出，不等 close
    child.on('exit', (code, signal) => void (exitTimer = setTimeout(() => byCode(code, signal), 300)))
    child.on('close', byCode)
  })
}
