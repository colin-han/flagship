import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ACCESS_FILE, EXIT, EXTERNAL_PATH, parseDuration, type CliAccess, type ExitCode, type SendRequest, type SendResult, type SessionsResult } from '../shared/externalMessages'
import { resolveAppDataRoot, resolveAppPaths } from './paths'

/**
 * `flagship` 命令行（D-117，docs/requirements/external-messages.md §2）：外部程序给 Flagship 的会话发消息。
 * 由 resources/bin/flagship 以 ELECTRON_RUN_AS_NODE 执行；只用 node 内置模块，不能引用 electron。
 */

/** 从进程启动算起的总时限（规格：整体 ≤ 5 秒，留出退出的余量） */
const TOTAL_MS = 4500

const USAGE = `用法：
  flagship send --pid <进程号> --from <来源名称> --message <文字>
  flagship send --project <项目> --to <成员> --from <来源名称> --message <文字>
  flagship sessions [--json]

send 的参数：
  --pid <进程号>        会话的进程号，或它启动的任何子进程的进程号
  --project, --to       按项目和成员找会话；成员可写显示名、编号或角色名
  --from <名称>         必填，来源名称；第一次使用时需要用户在 Flagship 里允许
  --message <文字>      消息正文，最长 2000 字；写 - 表示从标准输入读
  --key <标识>          同一标识的消息还没送达时，不重复排队
  --expires <时长>      到期还没送达就丢弃，如 30s、5m、1h，默认 10m
  --retry-after <时长>  到时间后再提醒会话一次
  --json                用 JSON 输出结果

退出码：0 已写入（或已排队，见 JSON 的 status） 2 参数错误 3 找不到会话 4 Flagship 没在运行
        5 来源未获允许 6 发得太频繁 7 会话休眠或离线，没有送达`

class UsageError extends Error {}

const SEND_FLAGS = new Set(['pid', 'project', 'to', 'from', 'message', 'key', 'expires', 'retry-after'])

export interface ParsedArgs {
  command: 'send' | 'sessions' | 'help'
  json: boolean
  values: Partial<Record<string, string>>
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv
  if (command === '--help' || command === '-h' || command === 'help') return { command: 'help', json: false, values: {} }
  if (command !== 'send' && command !== 'sessions') throw new UsageError(command === undefined ? '缺少命令' : `未知命令：${command}`)
  const out: ParsedArgs = { command, json: false, values: {} }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string
    if (arg === '--help' || arg === '-h') return { command: 'help', json: false, values: {} }
    if (arg === '--json') {
      out.json = true
      continue
    }
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(arg)
    if (!m || command !== 'send' || !SEND_FLAGS.has(m[1] as string)) throw new UsageError(`未知参数：${arg}`)
    const name = m[1] as string
    const value = m[2] ?? rest[++i]
    if (value === undefined) throw new UsageError(`--${name} 缺少值`)
    if (out.values[name] !== undefined) throw new UsageError(`--${name} 重复`)
    out.values[name] = value
  }
  return out
}

export function buildSendRequest(v: ParsedArgs['values'], callerPid: number, stdin: string | undefined): SendRequest {
  const duration = (name: string): number | undefined => {
    const raw = v[name]
    if (raw === undefined) return undefined
    const ms = parseDuration(raw)
    if (ms === undefined) throw new UsageError(`--${name} 不合法：写成 30s、5m、1h，最长 24h`)
    return ms
  }
  if (v.from === undefined) throw new UsageError('缺少 --from')
  if (v.message === undefined) throw new UsageError('缺少 --message')
  if (v.pid !== undefined && !/^[1-9]\d{0,9}$/.test(v.pid)) throw new UsageError('--pid 要是进程号')
  const expiresMs = duration('expires')
  const retryAfterMs = duration('retry-after')
  return {
    callerPid,
    ...(v.pid !== undefined ? { pid: Number(v.pid) } : {}),
    ...(v.project !== undefined ? { project: v.project } : {}),
    ...(v.to !== undefined ? { to: v.to } : {}),
    from: v.from,
    message: v.message === '-' ? (stdin ?? '') : v.message,
    ...(v.key !== undefined ? { key: v.key } : {}),
    ...(expiresMs !== undefined ? { expiresMs } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
  }
}

/** 正在运行的 app 的端口与凭证；没有凭证文件返回 undefined。 */
function readAccess(): CliAccess | undefined {
  const { dataDir } = resolveAppPaths({ appDataDir: resolveAppDataRoot(process.env, join(homedir(), 'Library', 'Application Support')), isPackaged: process.env.FLAGSHIP_CLI_CHANNEL !== 'dev' })
  try {
    return JSON.parse(readFileSync(join(dataDir, ACCESS_FILE), 'utf8')) as CliAccess
  } catch {
    return undefined
  }
}

class NotRunning extends Error {}

function post<T>(path: string, body: unknown): Promise<T> {
  const access = readAccess()
  if (!access) return Promise.reject(new NotRunning('Flagship 没在运行（没有找到访问凭证）'))
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = request(
      { host: '127.0.0.1', port: access.port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: `Bearer ${access.token}` } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          if (res.statusCode === 200) {
            try {
              return resolve(JSON.parse(text) as T)
            } catch {
              return reject(new NotRunning('Flagship 的答复无法识别'))
            }
          }
          if (res.statusCode === 401) return reject(new NotRunning('访问凭证无效：Flagship 可能没在运行，或正在重启'))
          reject(new NotRunning(`Flagship 处理请求出错（HTTP ${res.statusCode}）`))
        })
      }
    )
    req.on('error', () => reject(new NotRunning('Flagship 没在运行')))
    req.end(data)
  })
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (c: Buffer) => chunks.push(c))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

/** 写完输出再退出（管道里的输出不会被截断）。 */
function finish(code: ExitCode, text: string, toStderr = false): void {
  ;(toStderr ? process.stderr : process.stdout).write(`${text}\n`, () => process.exit(code))
}

async function main(argv: readonly string[]): Promise<void> {
  const json = argv.includes('--json')
  const fail = (code: ExitCode, status: string, message: string): void =>
    json ? finish(code, JSON.stringify({ code, status, message })) : finish(code, `flagship：${message}`, true)
  let waitingStdin = false
  setTimeout(
    () => (waitingStdin ? fail(EXIT.badArgs, 'invalid', '读取标准输入超时') : fail(EXIT.notRunning, 'not_running', 'Flagship 没有及时答复')),
    Math.max(0, TOTAL_MS - process.uptime() * 1000)
  )
  try {
    const args = parseArgs(argv)
    if (args.command === 'help') return finish(EXIT.ok, USAGE)
    if (args.command === 'sessions') {
      const r = await post<SessionsResult>(EXTERNAL_PATH.sessions, { callerPid: process.pid })
      if (r.code !== EXIT.ok) return fail(r.code, 'self_refused', r.message ?? '')
      if (json) return finish(EXIT.ok, JSON.stringify(r.sessions, null, 2))
      const rows = r.sessions.map((s) => [s.project, s.name, s.status, s.pid === null ? '-' : String(s.pid)].join('\t'))
      return finish(EXIT.ok, ['项目\t会话\t状态\t进程号', ...rows].join('\n'))
    }
    waitingStdin = args.values.message === '-'
    const stdin = waitingStdin ? await readStdin() : undefined
    waitingStdin = false
    const r = await post<SendResult>(EXTERNAL_PATH.send, buildSendRequest(args.values, process.pid, stdin))
    if (json) return finish(r.code, JSON.stringify(r))
    finish(r.code, r.code === EXIT.ok ? `${r.message}${r.session ? `（${r.project} / ${r.session}）` : ''}` : `flagship：${r.message}`, r.code !== EXIT.ok)
  } catch (e) {
    if (e instanceof UsageError) return fail(EXIT.badArgs, 'invalid', json ? e.message : `${e.message}\n\n${USAGE}`)
    fail(EXIT.notRunning, 'not_running', e instanceof Error ? e.message : String(e))
  }
}

// 单元测试直接引用上面的纯函数，不执行命令
if (process.env.FLAGSHIP_CLI_CHANNEL !== undefined) void main(process.argv.slice(2))
