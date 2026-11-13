import { spawn } from 'node:child_process'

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

/** 注入到每个会话 `--settings` env 的固定键（不属于 env profile，不参与 hello 自检的 clear 判断）。 */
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

/** 会话 `--settings` env 的固定条目：基础环境的白名单变量，再由 settings.json 的 sessionEnv 覆盖。 */
export function buildSessionEnv(base: NodeJS.ProcessEnv, override: Record<string, string> = {}): Record<string, string> {
  return { ...pickSessionEnv(base), ...override }
}

export type ShellRunner = (shell: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; code: number | null; timedOut: boolean }>

/** 默认实现：不经 shell 解释参数、stdin 关闭；超时 SIGKILL。 */
export const defaultShellRunner: ShellRunner = (shell, args, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn(shell, args, { stdio: ['ignore', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout.on('data', (c: Buffer) => chunks.push(c))
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ stdout: '', code: null, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout: Buffer.concat(chunks).toString('utf8'), code, timedOut })
    })
  })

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
