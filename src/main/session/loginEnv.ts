import { spawn } from 'node:child_process'
import { recordExec } from '../execStats'

/**
 * 从 Finder/`open` 启动时 process.env 只有 launchd 的最小 PATH（/usr/bin:/bin:/usr/sbin:/sbin），通常也没有 LANG。
 * 会话（以及冷启动的 claude 后台守护进程）若继承它，就找不到 volta/yarn/node。
 * 因此 app 启动时用登录 shell 解析一次 PATH、LANG 与代理变量，供所有 `claude` 调用和会话 env 使用。
 */

export const PROXY_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'all_proxy'
] as const

/** 注入到每个会话 `--settings` env 的固定键（不属于 Model Provider，不参与 hello 自检的 clear 判断）。 */
export const SESSION_ENV_KEYS: readonly string[] = ['PATH', 'LANG', ...PROXY_KEYS]

export const DEFAULT_LANG = 'en_US.UTF-8'
export const LOGIN_ENV_TIMEOUT_MS = 5000
const MARKER = '__FLAGSHIP_ENV_BEGIN__'

/** 解析 `printf MARKER; env -0` 的输出；MARKER 之前的内容（rc 文件打印的杂项）丢弃。找不到 MARKER 时抛错。 */
export function parseEnvNul(out: string): Record<string, string> {
  const i = out.lastIndexOf(MARKER)
  if (i < 0) throw new Error('登录 shell 输出中没有环境变量标记')
  const env: Record<string, string> = {}
  for (const item of out.slice(i + MARKER.length).split('\0')) {
    const eq = item.indexOf('=')
    if (eq <= 0) continue
    env[item.slice(0, eq)] = item.slice(eq + 1)
  }
  return env
}

/** 取出会话需要的白名单变量（PATH、LANG、代理），只保留非空值。 */
export function pickSessionEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of SESSION_ENV_KEYS) {
    const v = env[k]
    if (v) out[k] = v
  }
  return out
}

/** `claude` 调用的环境来源：process.env 叠加登录 shell 的白名单变量；仍无 LANG 时补默认值。 */
export function mergeLoginEnv(processEnv: NodeJS.ProcessEnv, login: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...processEnv, ...(login ? pickSessionEnv(login) : {}) }
  if (!merged.LANG) merged.LANG = DEFAULT_LANG
  return merged
}

const PROXY_KEY_SET: ReadonlySet<string> = new Set(PROXY_KEYS)

const PROXY_URL_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'] as const
/** 回环地址必须直连：Flagship MCP 在 127.0.0.1 上，代理不转发回环（返回 502，TK-399）。 */
export const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'] as const

/**
 * env 里有任何非空代理变量时，保证 `NO_PROXY` / `no_proxy` 都包含回环地址：
 * 两个变量已有项的并集（先 NO_PROXY 的顺序，再 no_proxy 多出的），再追加缺少的回环项；不重复、不改动原有项；
 * 两个变量写成同一个值。没有代理变量时原样返回（不添加）。
 */
export function ensureLoopbackNoProxy<V extends string | undefined>(env: Record<string, V>): Record<string, V | string> {
  if (!PROXY_URL_KEYS.some((k) => env[k])) return env
  const items: string[] = []
  const seen = new Set<string>()
  for (const raw of [env.NO_PROXY, env.no_proxy]) {
    for (const part of (raw ?? '').split(',')) {
      const t = part.trim()
      if (t === '' || seen.has(t.toLowerCase())) continue
      seen.add(t.toLowerCase())
      items.push(t)
    }
  }
  for (const h of LOOPBACK_NO_PROXY) if (!seen.has(h)) items.push(h)
  const value = items.join(',')
  return { ...env, NO_PROXY: value, no_proxy: value }
}

/** 代理地址是否带用户信息（`user:pass@host`，可带 scheme）；只看 host 之前的部分，路径里的 @ 不算。 */
export function proxyHasCredentials(value: string): boolean {
  const rest = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const authority = rest.split('/')[0]
  return authority.includes('@')
}

/**
 * 会话 `--settings` env 的固定条目：基础环境的白名单变量，再由 settings.json 的 sessionEnv 覆盖。
 * `--settings` 出现在进程 argv 中（`ps` 可见），带凭据的代理变量一律跳过，并返回一条不含值的警告。
 */
export function buildSessionEnv(
  base: NodeJS.ProcessEnv,
  override: Record<string, string> = {}
): { env: Record<string, string>; warnings: string[] } {
  const env: Record<string, string> = {}
  const skipped: string[] = []
  for (const [k, v] of Object.entries({ ...pickSessionEnv(base), ...override })) {
    if (PROXY_KEY_SET.has(k) && proxyHasCredentials(v)) skipped.push(k)
    else env[k] = v
  }
  const warnings =
    skipped.length > 0
      ? [`代理变量 ${skipped.join(', ')} 含用户名/密码，未注入会话环境（会话的 --settings 在进程参数中可见）；会话将不使用这些代理`]
      : []
  return { env, warnings }
}

export type ShellRunner = (shell: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; code: number | null; timedOut: boolean }>

/** shell 已退出但 stdout 仍被后台子进程占着时，最多再等这么久就按已收到的输出返回。 */
export const EXIT_GRACE_MS = 300

/** 定时器注入点（测试用）：让测试在子进程真正就绪后再手动触发超时，而不是依赖真实耗时。 */
export interface RunnerTimers {
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

const realTimers: RunnerTimers = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

/**
 * 默认实现：不经 shell 解释参数、stdin 关闭；独立进程组运行。
 * 保证在超时内返回：超时则杀掉整个进程组并立即返回；shell 退出后若 rc 文件留下的后台进程占着 stdout
 * 导致 'close' 不来，EXIT_GRACE_MS 后也返回。
 */
export function createShellRunner(timers: RunnerTimers = realTimers): ShellRunner {
  return (shell, args, timeoutMs) =>
    new Promise((resolve) => {
      recordExec('shell:login-env')
      const child = spawn(shell, args, { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
      const chunks: Buffer[] = []
      let done = false
      let graceTimer: unknown
      const finish = (code: number | null, timedOut: boolean): void => {
        if (done) return
        done = true
        timers.clearTimer(timer)
        if (graceTimer !== undefined) timers.clearTimer(graceTimer)
        child.stdout?.destroy()
        resolve({ stdout: Buffer.concat(chunks).toString('utf8'), code, timedOut })
      }
      const killGroup = (): void => {
        if (child.pid === undefined) return
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // 进程组已不存在
        }
      }
      const timer = timers.setTimer(() => {
        killGroup()
        finish(null, true)
      }, timeoutMs)
      child.stdout?.on('data', (c: Buffer) => chunks.push(c))
      child.on('error', () => finish(null, false))
      child.on('exit', (code) => {
        graceTimer = timers.setTimer(() => {
          killGroup() // 清理 rc 文件留下的后台进程
          finish(code, false)
        }, EXIT_GRACE_MS)
      })
      child.on('close', (code) => finish(code, false))
      child.unref()
    })
}

export const defaultShellRunner: ShellRunner = createShellRunner()

/** 以登录交互 shell 解析环境；失败返回 warning（不含任何变量值），调用方回退到 process.env。 */
export async function resolveLoginEnv(opts: {
  shell: string | undefined
  run?: ShellRunner
  timeoutMs?: number
}): Promise<{ env?: Record<string, string>; warning?: string }> {
  const shell = opts.shell || '/bin/zsh'
  const timeoutMs = opts.timeoutMs ?? LOGIN_ENV_TIMEOUT_MS
  const run = opts.run ?? defaultShellRunner
  const r = await run(shell, ['-ilc', `printf '%s' ${MARKER}; env -0`], timeoutMs)
  if (r.timedOut) return { warning: `解析登录 shell（${shell}）环境超时（${timeoutMs / 1000} 秒），会话将使用当前进程环境` }
  if (r.code !== 0) return { warning: `解析登录 shell（${shell}）环境失败（退出码 ${String(r.code)}），会话将使用当前进程环境` }
  try {
    const env = parseEnvNul(r.stdout)
    if (!env.PATH) return { warning: `登录 shell（${shell}）环境中没有 PATH，会话将使用当前进程环境` }
    return { env }
  } catch (e) {
    return { warning: `解析登录 shell（${shell}）环境失败：${e instanceof Error ? e.message : String(e)}，会话将使用当前进程环境` }
  }
}
