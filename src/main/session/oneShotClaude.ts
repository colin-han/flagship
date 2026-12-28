/**
 * 一次性 `claude -p` 的共用运行部分：启动、超时与取消（结束整个进程组）、读输出与用量、按槽位取模型。
 * 一次性审查（review/decisionReview.ts）和调研助手（research/）都用它。
 */
import { spawn } from 'node:child_process'
import { resolveSessionRuntime, type ModelDefaults, type ModelProfiles, type ModelSlot } from '../../shared/modelProfiles'
import type { ModelProvider } from '../../shared/types'
import type { SummaryUsage } from '../activity/summarizer'
import { ensureLoopbackNoProxy } from './loginEnv'
import { cleanEnv, providerExists, resolveProfile } from './modelProvider'

export type OneShotRuntime = { model: string; profile: ModelProvider } | { awaitingNetwork: string }

/** 某个会话配置（或槽位）实际用的模型与 Provider，与常驻会话同一套解析；缺密钥等抛错。 */
export function oneShotRuntime(opts: {
  session: { profileSlot?: ModelSlot; model: string; modelProvider: string }
  profiles: ModelProfiles | undefined
  projectProfile: string | undefined
  defaultModel: string
  defaults?: ModelDefaults
}): OneShotRuntime {
  const r = resolveSessionRuntime(opts.session, { profiles: opts.profiles, projectProfile: opts.projectProfile, modelProviderExists: providerExists, defaultModel: opts.defaultModel, defaults: opts.defaults })
  if (r.awaitingNetwork !== undefined) return { awaitingNetwork: r.awaitingNetwork }
  const profile = resolveProfile(r.modelProvider)
  if (!profile) throw new Error(`未知的 Model Provider：${r.modelProvider}`)
  return { model: r.model, profile }
}

export const oneShotEnv = (base: NodeJS.ProcessEnv, sessionEnv: Record<string, string>, profile: ModelProvider): Record<string, string> =>
  ensureLoopbackNoProxy({ ...cleanEnv(base), ...sessionEnv, ...Object.fromEntries(profile.clear.map((k) => [k, ''])), ...profile.set })

/** Provider 里的密钥值：输出里出现时要打码。 */
export const profileSecrets = (profile: ModelProvider): string[] =>
  Object.entries(profile.set).filter(([k, v]) => /TOKEN|KEY|SECRET|PASSWORD|BEARER/i.test(k) && v.length >= 6).map(([, v]) => v)

export const maskValues = (s: string, secrets: readonly string[]): string => secrets.reduce((out, secret) => out.split(secret).join('***'), s)

export class OneShotError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message)
  }
}

export interface ClaudeRun {
  stdout: string
  code: number | null
}

export interface RunClaudeOptions {
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  signal: AbortSignal
  /** 进程启动后立即回调（pid 也是进程组号） */
  onSpawn?: (pid: number) => void
  /** 报错里怎么称呼它，如「审查」 */
  what: string
  /** 到点回调一次，返回取消函数；缺省按墙钟 */
  startTimer?: (ms: number, onTimeout: () => void) => () => void
}

const wallTimer = (ms: number, onTimeout: () => void): (() => void) => {
  const t = setTimeout(onTimeout, ms)
  return () => clearTimeout(t)
}

/** 超时 / 取消时结束整个进程组（claude 自己拉起的子进程一起结束）。 */
export function runClaude(binary: string, args: string[], input: string, opts: RunClaudeOptions): Promise<ClaudeRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })
    if (child.pid !== undefined) opts.onSpawn?.(child.pid)
    let stdout = ''
    let failure: OneShotError | undefined
    const kill = (why: OneShotError): void => {
      failure ??= why
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const stopTimer = (opts.startTimer ?? wallTimer)(opts.timeoutMs, () => kill(new OneShotError(`${opts.what}超时（超过 ${Math.round(opts.timeoutMs / 1000)} 秒）`, true)))
    const onAbort = (): void => kill(new OneShotError(`${opts.what}已取消`, false))
    opts.signal.addEventListener('abort', onAbort, { once: true })
    const done = (): void => {
      stopTimer()
      opts.signal.removeEventListener('abort', onAbort)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      stdout += d
    })
    child.stdin.on('error', () => undefined) // 进程已退出时写 stdin 的 EPIPE
    child.on('error', (e) => {
      done()
      reject(new OneShotError(`启动 claude 失败：${e.message}`, false))
    })
    child.on('close', (code) => {
      done()
      if (failure) reject(failure)
      else resolve({ stdout, code })
    })
    child.stdin.end(input)
  })
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

export interface ClaudeOutput {
  result?: unknown
  is_error?: unknown
  subtype?: unknown
  session_id?: unknown
  modelUsage?: Record<string, Record<string, unknown>>
}

/** `--output-format json` 的输出；不是 JSON 对象返回 undefined。 */
export function parseClaudeOutput(stdout: string): ClaudeOutput | undefined {
  try {
    const v: unknown = JSON.parse(stdout)
    return typeof v === 'object' && v !== null ? (v as ClaudeOutput) : undefined
  } catch {
    return undefined
  }
}

export const usageOf = (out: ClaudeOutput | undefined): SummaryUsage[] =>
  Object.entries(out?.modelUsage ?? {}).map(([model, u]) => ({
    model,
    inputTokens: num(u['inputTokens']),
    outputTokens: num(u['outputTokens']),
    cacheWriteTokens: num(u['cacheCreationInputTokens']),
    cacheReadTokens: num(u['cacheReadInputTokens'])
  }))

/** 没有成功时的原因；成功返回 undefined。 */
export function claudeFailure(run: ClaudeRun, out: ClaudeOutput | undefined): string | undefined {
  if (run.code === 0 && out?.is_error !== true) return undefined
  return typeof out?.result === 'string' && out.result !== '' ? out.result : typeof out?.subtype === 'string' ? out.subtype : `退出码 ${run.code}`
}
