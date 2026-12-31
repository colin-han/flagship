/**
 * 调研脚本的沙箱（docs/requirements/readonly-agents.md §4）：macOS `sandbox-exec`，缺省全部拒绝，只放行列出的。
 * 只读靠它保证，不靠提示词或命令白名单。沙箱起不来就报错，绝不改为直接运行。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { lstat, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { recordExec } from '../execStats'
import { awakeTimeout } from '../proc/awakeClock'
import { CHECK_TOKEN_ENV, killProcessTree } from '../proc/killTree'
import { hasControlChar, secretSandboxRegexes } from '../session/secretPaths'

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
export const SCRIPT_TIMEOUT_MS = 2 * 60_000
export const SCRIPT_OUTPUT_LIMIT = 64 * 1024
export const WORK_DIR_LIMIT = 200 * 1024 * 1024
const SIZE_CHECK_MS = 1_000

export const INTERPRETERS = ['sh', 'python3', 'sqlite3', 'node'] as const
export type Interpreter = (typeof INTERPRETERS)[number]

/** 系统自带程序与运行库；不含 /etc、/var、/Library/Keychains、/Applications */
const SYSTEM_READ = ['/bin', '/usr/bin', '/usr/lib', '/usr/libexec', '/usr/share', '/System/Library', '/System/Cryptexes', '/System/Volumes/Preboot/Cryptexes', '/private/var/db/dyld', '/private/var/db/timezone', '/dev/fd']
const SYSTEM_FILES = ['/', '/dev', '/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', '/private/var/select/sh']
const SYSTEM_EXEC = ['/bin', '/usr/bin', '/usr/libexec']
/** 会请别的程序代为执行，或能改系统设置的 */
const DENIED_EXEC = ['open', 'osascript', 'launchctl', 'security', 'sudo', 'su', 'at', 'batch', 'crontab', 'ssh', 'defaults', 'sandbox-exec', 'automator', 'shortcuts'].flatMap((n) => [`/usr/bin/${n}`, `/bin/${n}`])

const DEV_TOOLS = ['/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer']
const BREW = ['/opt/homebrew', '/usr/local']

export interface InterpreterSpec {
  bin: string
  /** 它的运行库所在目录 */
  roots: string[]
}

const real = (p: string): string | undefined => {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}

/** 找本机已有的解释器；volta 的转发程序在沙箱里用不了，直接用它装好的 node。 */
export function findInterpreter(name: Interpreter, home: string): InterpreterSpec | undefined {
  if (name === 'sh') return { bin: '/bin/sh', roots: [] }
  if (name === 'sqlite3') return existsSync('/usr/bin/sqlite3') ? { bin: '/usr/bin/sqlite3', roots: [] } : undefined
  if (name === 'python3') for (const d of DEV_TOOLS) if (existsSync(join(d, 'usr/bin/python3'))) return { bin: join(d, 'usr/bin/python3'), roots: [d] }
  for (const b of BREW) {
    const bin = real(join(b, 'bin', name))
    if (bin?.startsWith(`${b}/Cellar/`)) return { bin, roots: [`${b}/Cellar`, `${b}/opt`, `${b}/lib`] }
  }
  if (name === 'node') {
    const root = join(home, '.volta/tools/image/node')
    let versions: string[] = []
    try {
      versions = readdirSync(root).filter((v) => /^\d/.test(v) && existsSync(join(root, v, 'bin/node')))
    } catch {
      /* 没有装 volta */
    }
    const v = versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1)
    if (v !== undefined) return { bin: join(root, v, 'bin/node'), roots: [join(root, v)] }
  }
  return undefined
}

const q = (p: string): string => {
  if (hasControlChar(p)) throw new Error('路径里有控制字符，不能用于沙箱')
  return `"${p.replace(/[\\"]/g, '\\$&')}"`
}
const sub = (paths: readonly string[]): string => paths.map((p) => `(subpath ${q(p)})`).join(' ')
const lit = (paths: readonly string[]): string => paths.map((p) => `(literal ${q(p)})`).join(' ')

/** 沙箱配置。路径都必须是解析过符号链接的真实路径。 */
export function sandboxProfile(o: { readDirs: readonly string[]; workDir: string; interpreterRoots: readonly string[] }): string {
  const read = [...o.readDirs, o.workDir, ...o.interpreterRoots]
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    `(allow process-exec ${sub([...SYSTEM_EXEC, ...o.interpreterRoots])})`,
    `(deny process-exec ${lit(DENIED_EXEC)})`,
    '(allow sysctl-read)',
    '(allow signal (target same-sandbox))',
    `(allow file-read* ${lit(SYSTEM_FILES)} ${sub([...SYSTEM_READ, ...read])})`,
    // 解析路径要能看到上级目录本身，看不到里面有什么
    `(allow file-read-metadata ${read.map((p) => `(path-ancestors ${q(p)})`).join(' ')})`,
    `(allow file-write* (subpath ${q(o.workDir)}) (literal "/dev/null"))`,
    // 临时目录本身不能删掉或换成链接：app 下次还要用它
    `(deny file-write-create file-write-unlink (literal ${q(o.workDir)}))`,
    `(deny file-read* file-write* ${secretSandboxRegexes().map((r) => `(regex #"${r}")`).join(' ')})`,
    '(deny network*)',
    ''
  ].join('\n')
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0
  for (const name of await readdir(dir).catch(() => [])) {
    const s = await lstat(join(dir, name)).catch(() => undefined)
    total += s?.isDirectory() ? await dirBytes(join(dir, name)) : (s?.size ?? 0)
  }
  return total
}

export interface ScriptRequest {
  interpreter: Interpreter
  script: string
  /** 仅 sqlite3：临时目录里的数据库文件名；缺省用内存库 */
  database?: string
}

export interface ScriptResult {
  /** 标准输出与错误输出，按先后，已截断 */
  output: string
  truncated: boolean
  exitCode: number | null
  /** 没有正常跑完的原因 */
  stopped?: string
  ms: number
}

export interface SandboxOptions {
  /** 只读目录：主工作目录、导出数据的目录（脚本里是 $REPO、$DATA） */
  readDirs: string[]
  /** 本次调研的临时目录，唯一能写的地方；必须是解析过符号链接的真实路径 */
  workDir: string
  /** 放沙箱配置的目录，脚本读不到 */
  privateDir: string
  home: string
  signal: AbortSignal
  timeoutMs?: number
  workDirLimit?: number
  sandboxExec?: string
  onSpawn?: (pid: number, token: string) => void
}

/** 在沙箱里跑一段脚本。结束、超时、取消后都清掉它留下的全部进程。 */
export async function runSandboxed(req: ScriptRequest, o: SandboxOptions): Promise<ScriptResult> {
  o.signal.throwIfAborted()
  const sandboxExec = o.sandboxExec ?? SANDBOX_EXEC
  if (process.platform !== 'darwin' || !existsSync(sandboxExec)) throw new Error('系统沙箱（sandbox-exec）不可用，没有运行脚本')
  const spec = findInterpreter(req.interpreter, o.home)
  if (!spec) throw new Error(`本机没有可用的 ${req.interpreter}`)
  const { workDir } = o
  // 上一段脚本可能把临时目录换成了指向别处的链接：那样就不能再把它当作可写目录
  if ((await realpath(workDir).catch(() => undefined)) !== workDir) throw new Error('临时目录已被脚本改动，不能再运行脚本')
  const readDirs = await Promise.all(o.readDirs.map((d) => realpath(d)))
  if (req.database !== undefined && !/^(?!\.)[\w.-]+(?:\/(?!\.)[\w.-]+)*$/.test(req.database)) throw new Error('database 只能是临时目录里的文件名')
  const id = randomBytes(6).toString('hex')
  const profile = join(o.privateDir, `${id}.sb`)
  await writeFile(profile, sandboxProfile({ readDirs, workDir, interpreterRoots: spec.roots }), { mode: 0o600 })

  const token = randomBytes(16).toString('hex')
  const limitBlocks = Math.ceil((o.workDirLimit ?? WORK_DIR_LIMIT) / 512)
  const timeoutMs = o.timeoutMs ?? SCRIPT_TIMEOUT_MS
  // 单个文件大小与 CPU 时间另由系统限制：即使有进程逃过清理，也会自己停下
  const wrapper = `ulimit -c 0; ulimit -f ${limitBlocks}; ulimit -t ${Math.ceil(timeoutMs / 1000) + 10}; echo "$0"; exec "$@"`
  const args = req.interpreter === 'sqlite3' ? ['-batch', '-bail', req.database ?? ':memory:'] : req.interpreter === 'sh' ? ['-s'] : ['-']
  const env = { PATH: '/usr/bin:/bin', HOME: workDir, TMPDIR: workDir, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', OPENSSL_CONF: '/dev/null', PYTHONDONTWRITEBYTECODE: '1', REPO: readDirs[0] ?? '', DATA: readDirs[1] ?? '', [CHECK_TOKEN_ENV]: token }
  recordExec('research-script')
  const started = Date.now()
  // 起始标记：能看到它，说明沙箱配置已经生效、脚本真的开始跑了
  const marker = `sandbox-ready-${id}`

  return new Promise((resolve, reject) => {
    const child = spawn(sandboxExec, ['-f', profile, '/bin/sh', '-c', wrapper, marker, spec.bin, ...args], { cwd: workDir, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const pid = child.pid
    if (pid !== undefined) o.onSpawn?.(pid, token)
    const chunks: Buffer[] = []
    let size = 0
    let stopped: string | undefined
    const cleanup = (): void => void killProcessTree({ ...(pid !== undefined ? { pgid: pid } : {}), token })
    const stop = (why: string): void => {
      stopped ??= why
      cleanup()
      // 逃出进程组的子进程可能还拿着输出管道
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const cancelTimer = awakeTimeout(timeoutMs, () => stop(`超过 ${Math.round(timeoutMs / 1000)} 秒，已结束`))
    let checking = false
    const sizeTimer = setInterval(() => {
      if (checking) return
      checking = true
      void dirBytes(workDir)
        .then((n) => {
          if (n > (o.workDirLimit ?? WORK_DIR_LIMIT)) stop(`临时目录超过 ${Math.round((o.workDirLimit ?? WORK_DIR_LIMIT) / 1024 / 1024)} MB，已结束`)
        })
        .finally(() => {
          checking = false
        })
    }, SIZE_CHECK_MS)
    const onAbort = (): void => stop('调研已结束或取消')
    o.signal.addEventListener('abort', onAbort, { once: true })
    const done = (): void => {
      cancelTimer()
      clearInterval(sizeTimer)
      o.signal.removeEventListener('abort', onAbort)
    }
    const onData = (d: Buffer): void => {
      size += d.length
      if (size - d.length <= SCRIPT_OUTPUT_LIMIT + marker.length + 1) chunks.push(d)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.stdin.on('error', () => undefined)
    child.on('error', (e) => {
      done()
      reject(new Error(`系统沙箱启动失败，没有运行脚本：${e.message}`))
    })
    // 主进程退出就算结束：后台子进程不等，直接清掉（清掉后输出管道才会关闭）
    child.on('exit', () => cleanup())
    child.on('close', (code) => {
      done()
      const all = Buffer.concat(chunks).toString('utf8')
      const head = `${marker}\n`
      const at = all.indexOf(head)
      if (at < 0 && stopped === undefined) return reject(new Error(`系统沙箱启动失败，没有运行脚本：${all.trim().slice(0, 500) || `退出码 ${code}`}`))
      const body = Buffer.from(at < 0 ? '' : all.slice(0, at) + all.slice(at + head.length))
      const truncated = body.length > SCRIPT_OUTPUT_LIMIT || size > SCRIPT_OUTPUT_LIMIT + head.length
      resolve({ output: body.subarray(0, SCRIPT_OUTPUT_LIMIT).toString('utf8'), truncated, exitCode: code, ...(stopped !== undefined ? { stopped } : {}), ms: Date.now() - started })
    })
    child.stdin.end(req.script)
  })
}

