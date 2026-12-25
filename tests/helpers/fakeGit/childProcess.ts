import childProcess, { type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { inMemory } from '../memory/tmpFs'
import { runGit } from './commands'
import { isShell, runDu, runShell, runTar } from './shell'

/**
 * 普通测试不启动任何进程（TK-576）：`child_process` 里的函数换成进程内的实现，git 由假 git 应答，
 * 异步启动的 bash、tar、du 有只够用例使用的简易实现（shell.ts）；其他命令按「找不到命令」失败，
 * 并由 takeBlockedCommands 交给 setup.ts 让用例失败。
 */

interface Outcome {
  code: number | null
  stdout: Buffer
  stderr: Buffer
  error?: NodeJS.ErrnoException
}
interface Options {
  cwd?: string | URL
  env?: NodeJS.ProcessEnv
  encoding?: BufferEncoding | 'buffer' | null
  input?: string | Buffer
  signal?: AbortSignal
  stdio?: unknown
  shell?: unknown
}
const blocked: string[] = []
/** 取出并清空试图启动的其他命令 */
export const takeBlockedCommands = (): string[] => blocked.splice(0)

const enoent = (call: string, file: string, args: readonly string[]): NodeJS.ErrnoException =>
  Object.assign(new Error(`${call} ${file} ENOENT`), { code: 'ENOENT', errno: -2, syscall: `${call} ${file}`, path: file, spawnargs: [...args] })

/** 磁盘上真实仓库里的目录：假 git 读不了，也不该让普通测试去读 */
const inRealRepo = (cwd: string): boolean => {
  if (inMemory(cwd)) return false
  for (let d = cwd; ; d = dirname(d)) {
    if (fs.existsSync(join(d, '.git'))) return true
    if (d === dirname(d)) return false
  }
}

function run(call: string, file: string, args: readonly string[], opts: Options, input?: Buffer): Outcome {
  const fail = (error: NodeJS.ErrnoException): Outcome => ({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error })
  const cwd = opts.cwd === undefined ? process.cwd() : String(opts.cwd)
  // 工作目录不存在时，真的也不会启动进程
  if (!fs.existsSync(cwd)) return fail(enoent(call, file, args))
  if ((file === 'tar' || file === 'du') && inMemory(args.find((a) => a.startsWith('/')))) return { code: 0, stdout: Buffer.from(file === 'tar' ? runTar(args) : runDu(args)), stderr: Buffer.alloc(0) }
  if (basename(file) !== 'git' || opts.shell || inRealRepo(cwd)) {
    blocked.push(`${[file, ...args].join(' ').slice(0, 200)}（目录 ${cwd}）`)
    return fail(enoent(call, file, args))
  }
  const r = runGit(args, { cwd, ...(opts.env ? { env: opts.env } : {}), ...(input ? { input } : {}) })
  return { code: r.code, stdout: Buffer.from(r.stdout), stderr: Buffer.from(r.stderr) }
}

type Callback = (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void
const decode = (b: Buffer, encoding: Options['encoding']): string | Buffer => (encoding === 'buffer' || encoding === null ? b : b.toString(encoding ?? 'utf8'))

/** 异步启动：下一轮事件循环才执行，与真进程一样不会在调用当下完成 */
function start(call: string, file: string, args: readonly string[], opts: Options, onDone?: (o: Outcome) => void): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined as number | undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    spawnfile: file,
    spawnargs: [file, ...args],
    ref: () => undefined,
    unref: () => undefined,
    kill: (signal: NodeJS.Signals = 'SIGTERM') => {
      if (child.exitCode !== null || child.signalCode !== null) return false
      child.killed = true
      child.signalCode = signal
      return true
    }
  })
  const chunks: Buffer[] = []
  child.stdin.on('data', (c: Buffer) => chunks.push(c))
  const finish = (o: Outcome): void => {
    onDone?.(o)
    if (o.error) {
      if (!onDone || child.listenerCount('error') > 0) child.emit('error', o.error)
      child.stdout.end()
      child.stderr.end()
      return
    }
    child.exitCode = o.code
    // stdio 里给的是文件描述符时，输出写进那个文件
    const fd = Array.isArray(opts.stdio) ? (opts.stdio[1] as unknown) : undefined
    if (typeof fd === 'number' && o.stdout.length + o.stderr.length > 0) fs.writeSync(fd, Buffer.concat([o.stdout, o.stderr]))
    child.stdout.end(o.stdout)
    child.stderr.end(o.stderr)
    child.emit('exit', o.code, child.signalCode)
    // 没人读输出时也要能走到 close
    if (onDone) {
      child.stdout.resume()
      child.stderr.resume()
    }
    setImmediate(() => child.emit('close', o.code, child.signalCode))
  }
  const nothing = { code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  const go = async (): Promise<void> => {
    if (child.signalCode !== null || opts.signal?.aborted) {
      const error = opts.signal?.aborted ? Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }) : undefined
      return finish(error ? { ...nothing, error } : nothing)
    }
    let out: Outcome
    try {
      const cwd = String(opts.cwd ?? '')
      const script = args.at(-1)
      if (isShell(file) && inMemory(cwd) && fs.existsSync(cwd) && args.length === 2 && script !== undefined) {
        const r = await runShell(script, cwd, () => child.signalCode !== null, opts.env)
        out = child.signalCode === null ? { code: r.code, stdout: Buffer.from(r.out), stderr: Buffer.alloc(0) } : nothing
      } else out = run(call, file, args, opts, chunks.length > 0 ? Buffer.concat(chunks) : undefined)
    } catch (e) {
      // 假 git 不支持的用法：当成命令失败会被被测代码吞掉，所以同时记下来让用例失败
      blocked.push((e as Error).message)
      out = { code: 128, stdout: Buffer.alloc(0), stderr: Buffer.from((e as Error).message) }
    }
    finish(out)
  }
  // 需要从 stdin 读内容的子命令等输入写完再执行
  if (args.includes('fast-import') || args.includes('--stdin')) child.stdin.on('end', () => void go())
  else setImmediate(() => void go())
  return child as unknown as ChildProcess
}

type Loose = [file: string, args?: readonly string[] | Options | Callback | null, opts?: Options | Callback | null, cb?: Callback]
function normalize(input: Loose): { file: string; args: readonly string[]; opts: Options; cb?: Callback } {
  const [file, ...rest] = input
  const args = Array.isArray(rest[0]) ? (rest.shift() as string[]).map(String) : []
  const opts = (rest.find((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) ?? {}) as Options
  const cb = rest.find((x) => typeof x === 'function') as Callback | undefined
  return { file, args, opts, ...(cb ? { cb } : {}) }
}

export function installFakeChildProcess(): void {
  const spawn = (...input: Loose): ChildProcess => {
    const { file, args, opts } = normalize(input)
    return start('spawn', file, args, opts)
  }
  const execFile = (...input: Loose): ChildProcess => {
    const { file, args, opts, cb } = normalize(input)
    return start('spawn', file, args, opts, (o) => {
      const [stdout, stderr] = [decode(o.stdout, opts.encoding), decode(o.stderr, opts.encoding)]
      if (o.error) return cb?.(Object.assign(o.error, { cmd: [file, ...args].join(' ') }), stdout, stderr)
      if (o.code === 0) return cb?.(null, stdout, stderr)
      cb?.(Object.assign(new Error(`Command failed: ${[file, ...args].join(' ')}\n${o.stderr.toString()}`), { code: o.code, killed: o.code === null, signal: o.code === null ? 'SIGTERM' : null, cmd: [file, ...args].join(' ') }), stdout, stderr)
    })
  }
  Object.defineProperty(execFile, promisify.custom, {
    value: (...input: Loose) => {
      let child: ChildProcess | undefined
      const p = new Promise((res, rej) => {
        child = execFile(...([...input, (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => (err ? rej(Object.assign(err, { stdout, stderr })) : res({ stdout, stderr }))] as unknown as Loose))
      })
      return Object.assign(p, { child })
    }
  })
  const spawnSync = (...input: Loose): object => {
    const { file, args, opts } = normalize(input)
    const o = run('spawnSync', file, args, opts, opts.input === undefined ? undefined : Buffer.from(opts.input))
    const enc = opts.encoding ?? 'buffer'
    const [stdout, stderr] = [decode(o.stdout, enc), decode(o.stderr, enc)]
    return { pid: 0, status: o.code, signal: null, stdout, stderr, output: [null, stdout, stderr], ...(o.error ? { error: o.error } : {}) }
  }
  const execFileSync = (...input: Loose): string | Buffer => {
    const { file, args, opts } = normalize(input)
    const o = run('spawnSync', file, args, opts, opts.input === undefined ? undefined : Buffer.from(opts.input))
    const enc = opts.encoding ?? 'buffer'
    if (o.error) throw o.error
    if (o.code !== 0) throw Object.assign(new Error(`Command failed: ${[file, ...args].join(' ')}\n${o.stderr.toString()}`), { status: o.code, signal: null, stdout: decode(o.stdout, enc), stderr: decode(o.stderr, enc) })
    return decode(o.stdout, enc)
  }
  const shellOnly = (name: string) => (cmd: string): never => {
    blocked.push(`${name} ${String(cmd).slice(0, 200)}`)
    throw enoent(name, String(cmd), [])
  }
  Object.assign(childProcess, { spawn, execFile, spawnSync, execFileSync, exec: shellOnly('exec'), execSync: shellOnly('execSync'), fork: shellOnly('fork') })
  syncBuiltinESMExports()
}
