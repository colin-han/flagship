/**
 * 一次性 `claude -p` 唯一的启动处（docs/requirements/domain-models.md「模型 6」）：只读参数与禁读密钥、按槽位取模型、
 * 超时（不算电脑休眠）与取消（结束整个进程组）、进程登记与残留清理、在跑列表、读输出、错误分类、记用量。
 * 合并审查、验证、memory 改进、调研、活动总结都走这里；新增一种只需写提示词、输出格式和参数。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { resolveSessionRuntime, type ModelDefaults, type ModelProfiles, type ModelSlot } from '../../shared/modelProfiles'
import type { ModelProvider } from '../../shared/types'
import type { SummaryUsage } from '../activity/summarizer'
import { appendActivityUsage } from '../cost/activityUsage'
import { recordExec } from '../execStats'
import { awakeTimeout } from '../proc/awakeClock'
import { CHECK_TOKEN_ENV } from '../proc/killTree'
import { clearMarker, killLeftoversIn, markIn } from '../review/leftoverProcess'
import { ensureLoopbackNoProxy } from './loginEnv'
import { cleanEnv, providerExists, resolveProfile } from './modelProvider'
import { secretDenyRules } from './secretPaths'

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

/** 模型现在能不能用；不能时抛出带重试判断的错误。 */
export function requireRuntime(runtime: () => OneShotRuntime): { model: string; profile: ModelProvider } {
  let r: OneShotRuntime
  try {
    r = runtime()
  } catch (e) {
    throw new OneShotError(e instanceof Error ? e.message : String(e), false)
  }
  if ('awaitingNetwork' in r) throw new OneShotError(`等待网络确认（智能 Profile ${r.awaitingNetwork}）`, true)
  return r
}

/** 在一份 `--settings` 内容上并入禁读密钥规则（不覆盖已有的 env、其他规则）。建项目助手也用它。 */
export function denySecretsSettings(settings?: string): string {
  const base = (settings === undefined ? {} : JSON.parse(settings)) as { permissions?: { deny?: string[] } }
  return JSON.stringify({ ...base, permissions: { ...base.permissions, deny: [...(base.permissions?.deny ?? []), ...secretDenyRules()] } })
}

/**
 * 只读 agent 的参数：只有读文件和搜索的工具（默认权限模式，工作目录与 --add-dir 之外读不到），读不到密钥文件，
 * 不读任何设置与 MCP（mcp 给定时只连它）。keepSession = 保留会话记录，之后能接着问。
 */
export function readOnlyArgs(o: { model: string; system: string; addDir?: string; mcp?: { config: string; allowedTools: readonly string[] }; keepSession?: boolean; resume?: string }): string[] {
  return [
    '-p', '--model', o.model, '--system-prompt', o.system, '--tools', 'Read,Grep,Glob', ...(o.mcp ? ['--allowedTools', o.mcp.allowedTools.join(',')] : []),
    '--permission-mode', 'default', '--setting-sources', '', '--settings', denySecretsSettings(),
    '--strict-mcp-config', ...(o.mcp ? ['--mcp-config', o.mcp.config] : []), '--disable-slash-commands',
    ...(o.keepSession ? [] : ['--no-session-persistence']), '--output-format', 'json',
    ...(o.addDir !== undefined ? ['--add-dir', o.addDir] : []),
    ...(o.resume !== undefined ? ['--resume', o.resume, '--fork-session'] : [])
  ]
}

/** claude 进程里用到的部分（测试用假的代替）。 */
export type ClaudeChild = EventEmitter & { pid?: number; stdin: Writable; stdout: Readable; kill: (signal: NodeJS.Signals) => boolean }
export type ClaudeSpawn = (binary: string, args: string[], o: { cwd: string; env: Record<string, string> }) => ClaudeChild

const spawnClaude: ClaudeSpawn = (binary, args, o) => spawn(binary, args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })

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
  /** 到点回调一次，返回取消函数；缺省只算电脑醒着的时间 */
  startTimer?: (ms: number, onTimeout: () => void) => () => void
  spawn?: ClaudeSpawn
}

/** 超时 / 取消时结束整个进程组（claude 自己拉起的子进程一起结束）。 */
export function runClaude(binary: string, args: string[], input: string, opts: RunClaudeOptions): Promise<ClaudeRun> {
  return new Promise((resolve, reject) => {
    const child = (opts.spawn ?? spawnClaude)(binary, args, { cwd: opts.cwd, env: opts.env })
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
    const stopTimer = (opts.startTimer ?? awakeTimeout)(opts.timeoutMs, () => kill(new OneShotError(`${opts.what}超时（超过 ${Math.round(opts.timeoutMs / 1000)} 秒）`, true)))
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
      // claude 退出后还留在它进程组里的子进程一起结束
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        /* 组里已经没有进程 */
      }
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

export type OneShotSource = 'decision-review' | 'verify-select' | 'research' | 'activity-summary'

export interface RunningOneShot {
  source: OneShotSource
  what: string
  cwd: string
  startedAt: number
}

const running = new Set<RunningOneShot>()
export const runningOneShots = (): RunningOneShot[] => [...running]

export interface OneShotOptions extends RunClaudeOptions {
  source: OneShotSource
  /** 进程登记目录：app 意外退出后用 {@link recoverOneShots} 结束残留 */
  procDir?: string
  /** 测试注入 */
  run?: typeof runClaude
}

/** 跑一次：记账（执行计数）、登记进程、列进在跑列表。 */
export async function runOneShot(binary: string, args: string[], input: string, o: OneShotOptions): Promise<ClaudeRun> {
  const { source, procDir, run, onSpawn, ...rest } = o
  const token = randomUUID()
  const entry: RunningOneShot = { source, what: o.what, cwd: o.cwd, startedAt: Date.now() }
  let marker: string | undefined
  recordExec(`claude:${source}`)
  running.add(entry)
  try {
    return await (run ?? runClaude)(binary, args, input, {
      ...rest,
      env: { ...rest.env, [CHECK_TOKEN_ENV]: token },
      onSpawn: (pid) => {
        if (procDir !== undefined) marker = markIn(procDir, { pid, cwd: o.cwd, token })
        onSpawn?.(pid)
      }
    })
  } finally {
    running.delete(entry)
    if (marker !== undefined) clearMarker(marker)
  }
}

/** 项目数据目录里一次性 agent 的进程登记目录（调研按每次调研另放，见 research/） */
export const ONE_SHOT_PROCS_DIR = 'one-shot-procs'

/** 结束上次 app 退出时留下的一次性 agent。 */
export const recoverOneShots = (procDir: string): Promise<void> => killLeftoversIn(procDir, 'tree')

/** claude 没有成功时抛出，带重试判断。prefix 是报错开头。 */
export function requireResult(run: ClaudeRun, out: ClaudeOutput | undefined, prefix = 'claude -p 失败'): void {
  const detail = claudeFailure(run, out)
  if (detail !== undefined) throw new OneShotError(`${prefix}：${detail.slice(0, 300)}`, retryableError(detail))
}

/** 把这次的用量记进账本。 */
export async function recordUsage(usageFile: string, usage: readonly SummaryUsage[], o: { at?: string; ref?: string } = {}): Promise<void> {
  const t = o.at ?? new Date().toISOString()
  for (const u of usage) await appendActivityUsage(usageFile, { t, ...u, ...(o.ref !== undefined ? { ref: o.ref } : {}) })
}

/** 请求在到达 Anthropic 之前被网络环境拦下（换网络、VPN、代理切换时出现），这种 403 是网络原因，重试有用（TK-670）。 */
const NETWORK_BLOCKED = /network this request came from|blocked before it reached|check your vpn or network/i

/** claude 报错时值不值得重试：限额、过载、网络、超时重试有用；鉴权、模型、配置重试无用。 */
export function retryableError(message: string): boolean {
  if (NETWORK_BLOCKED.test(message)) return true
  return !/\b(400|401|403|404)\b|authentication|invalid[ _-]?api[ _-]?key|unauthorized|forbidden|not_found|model.{0,40}(not exist|not found|not supported)|logged in|\/login|credit balance/i.test(message)
}
