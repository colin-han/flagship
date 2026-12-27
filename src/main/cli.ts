import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { ACCESS_FILE, EXIT, EXTERNAL_PATH, parseDuration, type CliAccess, type ExitCode, type SendRequest, type SendResult, type SessionsResult } from '../shared/externalMessages'
import { resolveAppDataRoot, resolveAppPaths } from './paths'

/**
 * `flagship` 命令行（D-117，docs/requirements/external-messages.md §2）：外部程序给 Flagship 的会话发消息、读事件。
 * 由 resources/bin/flagship 以 ELECTRON_RUN_AS_NODE 执行；只用 node 内置模块，不能引用 electron。
 */

/** 从进程启动算起的总时限（规格：整体 ≤ 5 秒，留出退出的余量） */
const TOTAL_MS = 4500

const USAGE = `用法：
  flagship send --pid <进程号> --from <来源名称> --message <文字>
  flagship send --project <项目> --to <成员> --from <来源名称> --message <文字>
  flagship sessions [--json]
  flagship export --project <项目> [--out <目录>]
  flagship events [--project <项目>] [--follow] [--since <时间>]

send 的参数：
  --pid <进程号>        会话的进程号，或它启动的任何子进程的进程号
  --project, --to       按项目和成员找会话；成员可写显示名、编号或角色名
  --from <名称>         必填，来源名称；第一次使用时需要用户在 Flagship 里允许
  --message <文字>      消息正文，最长 2000 字；写 - 表示从标准输入读
  --key <标识>          同一标识的消息还没送达时，不重复排队
  --expires <时长>      到期还没送达就丢弃，如 30s、5m、1h，默认 10m
  --retry-after <时长>  到时间后再提醒会话一次
  --json                用 JSON 输出结果

export：把项目的消息数据库写回原来的文件格式（events.jsonl、讨论记录、任务留言）。先退出 Flagship 再运行。
  --project <项目>      项目标识（数据目录 projects/ 下的目录名）
  --out <目录>          只在这个空目录里写一份，项目不变；不给则改回旧格式，之后可以用旧版 Flagship 打开

events：只读输出项目事件，每行一个 JSON（原 events.jsonl 的字段，另带 project）。Flagship 没在运行也能用。
  --project <项目>      只看这个项目，默认全部
  --follow              持续输出新事件；默认从当前末尾开始
  --since <时间>        从这个时间起输出，如 2026-01-31T09:00:00+08:00

退出码：0 成功；发消息时 0 = 已写入（或已排队，见 JSON 的 status） 2 参数错误 3 找不到会话 4 Flagship 没在运行
        5 来源未获允许 6 发得太频繁 7 会话休眠或离线，没有送达 8 导出失败或事件读取失败`

class UsageError extends Error {}

const FLAGS = {
  send: new Set(['pid', 'project', 'to', 'from', 'message', 'key', 'expires', 'retry-after']),
  export: new Set(['project', 'out']),
  sessions: new Set<string>(),
  events: new Set(['project', 'since'])
}

export interface ParsedArgs {
  command: 'send' | 'sessions' | 'export' | 'events' | 'help'
  json: boolean
  follow?: boolean
  values: Partial<Record<string, string>>
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv
  if (command === '--help' || command === '-h' || command === 'help') return { command: 'help', json: false, values: {} }
  if (command !== 'send' && command !== 'sessions' && command !== 'export' && command !== 'events') throw new UsageError(command === undefined ? '缺少命令' : `未知命令：${command}`)
  const out: ParsedArgs = { command, json: false, values: {} }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string
    if (arg === '--help' || arg === '-h') return { command: 'help', json: false, values: {} }
    if (arg === '--json') {
      out.json = true
      continue
    }
    if (arg === '--follow' && command === 'events') {
      out.follow = true
      continue
    }
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(arg)
    if (!m || !FLAGS[command].has(m[1] as string)) throw new UsageError(`未知参数：${arg}`)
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

const appPaths = (): ReturnType<typeof resolveAppPaths> =>
  resolveAppPaths({ appDataDir: resolveAppDataRoot(process.env, join(homedir(), 'Library', 'Application Support')), isPackaged: process.env.FLAGSHIP_CLI_CHANNEL !== 'dev' })

/** 正在运行的 app 的端口与凭证；没有凭证文件返回 undefined。 */
function readAccess(): CliAccess | undefined {
  const { dataDir } = appPaths()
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

/** 本机端口有人应答就认为 app 在运行（凭证文件在 app 退出后可能还留着）。 */
function appRunning(): Promise<boolean> {
  const access = readAccess()
  if (!access) return Promise.resolve(false)
  return new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port: access.port })
    s.setTimeout(2000, () => (s.destroy(), resolve(true)))
    s.once('connect', () => (s.destroy(), resolve(true)))
    s.once('error', () => resolve(false))
  })
}

/** 导出（docs/requirements/unified-timeline.md §10）：不经过 app，直接读写数据目录，所以要求 app 已退出。 */
async function runExport(v: ParsedArgs['values']): Promise<string> {
  if (!v.project || !/^[a-z0-9][a-z0-9-]*$/.test(v.project)) throw new UsageError('缺少 --project，或项目标识不合法')
  const dir = appPaths().projectDir(v.project)
  if (!existsSync(join(dir, 'project.json'))) throw new UsageError(`没有项目 ${v.project}`)
  const out = v.out === undefined ? undefined : resolvePath(v.out)
  if (out !== undefined && existsSync(out) && readdirSync(out).length > 0) throw new UsageError(`${out} 不是空目录`)
  if (await appRunning()) throw new Error('Flagship 正在运行，先退出再导出')
  // Node 对 node:sqlite 的实验功能提示，对用户没有意义
  process.removeAllListeners('warning')
  const { exportTimeline } = await import('./store/timeline/timelineMigration')
  const r = await exportTimeline(dir, out)
  return `已导出：事件 ${r.events} 条、讨论记录 ${r.entries} 条、任务留言 ${r.comments} 条，写到 ${out ?? dir}${out === undefined ? '。项目已改回旧格式；数据库移到了 timeline-backup 目录' : ''}`
}

const FOLLOW_POLL_MS = 1000

/** 只读输出事件（docs/requirements/external-messages.md §10）。--follow 时不返回，直到被结束或输出端关闭。 */
async function runEvents(args: ParsedArgs): Promise<never> {
  const { project, since: rawSince } = args.values
  const since = rawSince === undefined ? undefined : Date.parse(rawSince)
  if (since !== undefined && Number.isNaN(since)) throw new UsageError('--since 要是时间，如 2026-01-31T09:00:00+08:00')
  if (project !== undefined && (!/^[a-z0-9][a-z0-9-]*$/.test(project) || !existsSync(join(appPaths().projectDir(project), 'project.json')))) throw new UsageError(`没有项目 ${project}`)
  // Node 对 node:sqlite 的实验功能提示，不能混进输出
  process.removeAllListeners('warning')
  // 接收方不读了（如 | head）就结束
  process.stdout.on('error', () => process.exit(EXIT.ok))
  const { EventTail } = await import('./cliEvents')
  const tail = new EventTail(appPaths().dataDir, { ...(project !== undefined ? { project } : {}), ...(since !== undefined ? { since } : {}), follow: args.follow === true })
  const warned = new Map<string, string>()
  for (;;) {
    const r = tail.read()
    for (const e of r.errors) {
      // 跟踪时同一个问题只说一次
      if (warned.get(e.project) !== e.message) process.stderr.write(`flagship：读不了项目 ${e.project} 的事件：${e.message}\n`)
      warned.set(e.project, e.message)
    }
    const text = r.events.map((e) => `${JSON.stringify(e)}\n`).join('')
    if (!args.follow) return new Promise(() => process.stdout.write(text, () => process.exit(r.errors.length > 0 ? EXIT.failed : EXIT.ok)))
    if (text !== '') process.stdout.write(text)
    await new Promise((done) => setTimeout(done, FOLLOW_POLL_MS))
  }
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
  const timer = setTimeout(
    () => (waitingStdin ? fail(EXIT.badArgs, 'invalid', '读取标准输入超时') : fail(EXIT.notRunning, 'not_running', 'Flagship 没有及时答复')),
    Math.max(0, TOTAL_MS - process.uptime() * 1000)
  )
  try {
    const args = parseArgs(argv)
    if (args.command === 'help') return finish(EXIT.ok, USAGE)
    if (args.command === 'export') {
      // 导出按数据多少需要几秒到几十秒，不受发消息的时限约束
      clearTimeout(timer)
      return await runExport(args.values).then(
        (text) => finish(EXIT.ok, json ? JSON.stringify({ code: EXIT.ok, status: 'exported', message: text }) : text),
        (e: unknown) => {
          if (e instanceof UsageError) throw e
          fail(EXIT.failed, 'export_failed', `没有导出：${e instanceof Error ? e.message : String(e)}`)
        }
      )
    }
    if (args.command === 'events') {
      clearTimeout(timer)
      return await runEvents(args)
    }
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
