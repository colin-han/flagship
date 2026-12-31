import { execBounded, type BoundedExecError } from '../proc/boundedExec'
import { execLabel, recordExec } from '../execStats'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AgentListEntry } from '../../shared/types'
import type { ModelProvider } from '../../shared/types'
import { buildSettings, buildStartArgs, cleanEnv, type StartSpec } from './modelProvider'
import { keepSecretsOffArgv, removeSettingsFile, sessionSettingsPath } from './settingsFile'

export type ExecFn = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }
) => Promise<{ stdout: string; stderr: string; code: number }>

function spawnErrorText(err: { code?: string | number | null; signal?: NodeJS.Signals | null }): string {
  if (err.signal) return `killed by ${err.signal}\n`
  return `spawn error: ${String(err.code ?? 'unknown')}\n`
}

/** 启动 / 停止会话的上限（机器很忙时启动一个会话要几十秒）；读会话列表的上限短得多，它卡住会让轮询和派单停下（TK-564）。 */
const CLAUDE_TIMEOUT_MS = 180_000
const LIST_TIMEOUT_MS = 60_000

/** 默认实现：execFile（无 shell），非零退出不 reject，而是返回 code。 */
export const defaultExec: ExecFn = async (cmd, args, opts) => {
  recordExec(execLabel(cmd, args))
  const timeout = opts.timeoutMs ?? CLAUDE_TIMEOUT_MS
  try {
    return { ...(await execBounded(cmd, args, { cwd: opts.cwd, env: opts.env, maxBuffer: 16 * 1024 * 1024, timeout, ...(opts.signal ? { signal: opts.signal } : {}) })), code: 0 }
  } catch (e) {
    // 不使用 err.message：它包含完整 argv（含 --settings JSON 与提示词），可能带密钥。
    const err = e as BoundedExecError
    const extra = err.timedOut ? `超过 ${Math.round(timeout / 1000)} 秒没有完成\n` : typeof err.code === 'number' ? '' : spawnErrorText(err)
    return { stdout: err.stdout ?? '', stderr: extra + (err.stderr ?? ''), code: typeof err.code === 'number' ? err.code : 1 }
  }
}

export interface ClaudeCli {
  start(spec: StartSpec): Promise<{ bgId: string }>
  stop(idOrName: string): Promise<void>
  listAlive(): Promise<AgentListEntry[]>
  /** 用该 profile 的环境跑一次轻量探测（`claude -p ping`，无副作用），确认凭据有效；缺省的实现视为有效 */
  probe?(profile: ModelProvider): Promise<{ ok: boolean; detail?: string }>
}

export function resolveClaudeBinary(opts: {
  claudePath?: string
  home: string
  pathEnv: string
  exists?: (p: string) => boolean
}): string {
  const exists = opts.exists ?? existsSync
  if (opts.claudePath) return opts.claudePath
  const local = path.join(opts.home, '.local', 'bin', 'claude')
  if (exists(local)) return local
  for (const dir of opts.pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, 'claude')
    if (exists(candidate)) return candidate
  }
  throw new Error('未找到 claude 可执行文件：请安装 Claude Code，或在设置中指定 claudePath')
}

/** 凭据探测的超时。 */
const PROBE_TIMEOUT_MS = 90_000
const BG_RE = /backgrounded · (\S+) · (.+)/

/** `baseEnv`：已叠加登录 shell PATH/LANG/代理的环境（见 loginEnv.ts），默认 process.env；总会经 cleanEnv 过滤。 */
export function createClaudeCli(opts: { binary: string; settingsDir: string; exec?: ExecFn; baseEnv?: NodeJS.ProcessEnv }): ClaudeCli {
  const exec = opts.exec ?? defaultExec
  const run = (args: string[], cwd?: string, timeoutMs?: number): ReturnType<ExecFn> =>
    exec(opts.binary, args, { cwd, env: cleanEnv(opts.baseEnv ?? process.env), ...(timeoutMs ? { timeoutMs } : {}) })

  return {
    async start(spec) {
      const r = await run(keepSecretsOffArgv(buildStartArgs(spec), sessionSettingsPath(opts.settingsDir, spec.name)), spec.cwd)
      const m = BG_RE.exec(r.stdout)
      if (r.code !== 0 || !m) {
        if (r.stderr.includes('Workspace not trusted')) {
          throw new Error(
            `启动会话 ${spec.name} 失败：工作区未被信任，请在该仓库运行一次 \`claude\` 并接受信任提示后重试。原始输出：${r.stderr.trim().slice(0, 2000)}`
          )
        }
        const detail = (r.stderr.trim() || r.stdout.trim() || '无输出').slice(0, 2000)
        throw new Error(`启动会话 ${spec.name} 失败（退出码 ${r.code}）：${detail}`)
      }
      return { bgId: m[1] }
    },
    async stop(idOrName) {
      const r = await run(['stop', idOrName])
      if (r.code !== 0) {
        throw new Error(`停止会话 ${idOrName} 失败（退出码 ${r.code}）：${(r.stderr.trim() || r.stdout.trim()).slice(0, 2000)}`)
      }
    },
    async probe(profile) {
      // 与会话启动同一套 --settings env；输出只取首行摘要（不含参数，参数里可能有密钥）。
      const file = sessionSettingsPath(opts.settingsDir, `probe-${randomBytes(6).toString('hex')}`)
      const r = await run(keepSecretsOffArgv(['-p', 'ping', '--settings', JSON.stringify(buildSettings(profile))], file), undefined, PROBE_TIMEOUT_MS).finally(() => removeSettingsFile(file))
      if (r.code === 0) return { ok: true }
      const first = (r.stderr.trim() || r.stdout.trim()).split('\n')[0]?.slice(0, 200)
      return { ok: false, detail: first ? `退出码 ${r.code}：${first}` : `退出码 ${r.code}` }
    },
    async listAlive() {
      const r = await run(['agents', '--json'], undefined, LIST_TIMEOUT_MS)
      if (r.code !== 0) {
        throw new Error(`读取会话列表失败（退出码 ${r.code}）：${(r.stderr.trim() || r.stdout.trim()).slice(0, 2000)}`)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(r.stdout)
      } catch {
        throw new Error(`解析 claude agents --json 输出失败：${r.stdout.slice(0, 500)}`)
      }
      if (!Array.isArray(parsed)) throw new Error('claude agents --json 输出不是数组')
      return (parsed as AgentListEntry[]).filter((e) => e.kind === 'background' && typeof e.pid === 'number')
    }
  }
}
