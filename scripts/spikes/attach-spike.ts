/**
 * Task 2 会话托管探针（spike）：验证 `claude --bg` + `claude attach` 能否作为 Flagship 的会话托管方式。
 *
 * 这是一次性探针脚本，保留在仓库中作为结论文档
 * docs/superpowers/notes/2026-11-13-session-hosting-spike.md 的实验记录。
 *
 * 运行方式（node-pty 已由 postinstall 按 Electron ABI 重建，所以用 Electron 自带的 node 运行）：
 *   node_modules/.bin/tsc --module commonjs --moduleResolution node --target es2022 --esModuleInterop \
 *     --skipLibCheck --types node --outDir <outDir> scripts/spikes/attach-spike.ts
 *   ELECTRON_RUN_AS_NODE=1 NODE_PATH=$PWD/node_modules node_modules/.bin/electron \
 *     <outDir>/attach-spike.js <command> [...args]
 *
 * 子命令：
 *   start <name> <cwd> <prompt> [settingsJson]  以最小环境启动 `claude --bg`（settings 默认 env:{} + crossSessionInbound）
 *   agents [--all]                     打印 flagship-spike-* 会话的 `claude agents --json` 条目
 *   watch <nameOrId> <seconds>         每秒轮询 agents，打印字段变化（用于测量 busy→idle 延迟）
 *   attach <id> <tag> <scenario.json>  node-pty 运行 `claude attach <id>`，按脚本写入/等待/杀进程
 *   multi <id> <tag> <writeText>       两个 node-pty 同时 attach 同一会话，观察互斥/踢出行为
 *   replay <raw-file> [cols] [rows]    用 @xterm/headless 回放原始输出并打印最后屏幕
 *   stop <id>                          `claude stop <id>`（只用于 flagship-spike-* 会话）
 *
 * 环境变量：
 *   SPIKE_CLAUDE_BIN  claude 可执行文件绝对路径（默认 `claude`）
 *   SPIKE_OUT_DIR     原始输出存放目录（默认 cwd）
 *   SPIKE_ATTACH_CWD  `claude attach` 进程的 cwd（默认 HOME；应设为会话 cwd，见结论文档）
 */
import { execFile } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn as ptySpawn, type IPty } from 'node-pty'
import { Terminal } from '@xterm/headless'

const CLAUDE = process.env.SPIKE_CLAUDE_BIN ?? 'claude'
const OUT_DIR = process.env.SPIKE_OUT_DIR ?? process.cwd()
const COLS = 120
const ROWS = 40
const NAME_PREFIX = 'flagship-spike-'
const SESSION_SETTINGS = JSON.stringify({ env: {}, crossSessionInbound: 'accept' })

interface AgentEntry {
  id?: string
  sessionId: string
  name?: string
  cwd: string
  kind: string
  pid?: number
  status?: string
  state?: string
  [extra: string]: unknown
}

type Step =
  | { wait: number }
  | { write: string }
  | { waitFor: string; timeout: number }
  | { snapshot: string }
  | { agents: string }
  | { kill: true; signal?: string }
  | { resize: [number, number] }

/** Task 7 规定的最小环境：只带 HOME USER PATH TERM LANG SHELL。 */
function minimalEnv(): Record<string, string> {
  const pick = (k: string): string => process.env[k] ?? ''
  return {
    HOME: pick('HOME'),
    USER: pick('USER'),
    PATH: pick('PATH'),
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    SHELL: pick('SHELL')
  }
}

function ts(): string {
  return new Date().toISOString().slice(11, 23)
}

function log(msg: string): void {
  console.log(`[${ts()}] ${msg}`)
}

function run(
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {}
): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    execFile(
      CLAUDE,
      args,
      { cwd: opts.cwd, env: minimalEnv(), timeout: opts.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : null) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr), ms: Date.now() - t0 })
      }
    )
  })
}

async function listAgents(all: boolean): Promise<AgentEntry[]> {
  const r = await run(all ? ['agents', '--json', '--all'] : ['agents', '--json'], { timeoutMs: 20_000 })
  if (r.code !== 0) throw new Error(`claude agents failed (${r.code}): ${r.stderr}`)
  const parsed = JSON.parse(r.stdout) as AgentEntry[]
  return parsed.filter((e) => (e.name ?? '').startsWith(NAME_PREFIX))
}

function fmtAgent(e: AgentEntry): string {
  const { id, name, kind, pid, status, state } = e
  return JSON.stringify({ id, name, kind, pid, status, state })
}

async function printAgents(label: string): Promise<void> {
  const live = await listAgents(false)
  const all = await listAgents(true)
  log(`agents[${label}] --json: ${live.map(fmtAgent).join(' | ') || '(none)'}`)
  log(`agents[${label}] --all : ${all.map(fmtAgent).join(' | ') || '(none)'}`)
}

/** 读取 headless 终端当前屏幕（活动缓冲区可视区域）。 */
function screenText(term: Terminal): string {
  const buf = term.buffer.active
  const lines: string[] = []
  for (let y = buf.viewportY; y < buf.viewportY + term.rows; y++) {
    lines.push(buf.getLine(y)?.translateToString(true) ?? '')
  }
  return lines.join('\n').replace(/\n+$/, '')
}

interface Attached {
  pty: IPty
  term: Terminal
  rawFile: string
  exited: { exitCode: number; signal?: number } | null
  bytes: number
}

function attach(id: string, tag: string): Attached {
  const rawFile = join(OUT_DIR, `${tag}.raw`)
  writeFileSync(rawFile, '')
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
  const pty = ptySpawn(CLAUDE, ['attach', id], {
    name: 'xterm-256color',
    cols: COLS,
    rows: ROWS,
    cwd: process.env.SPIKE_ATTACH_CWD ?? process.env.HOME,
    env: minimalEnv()
  })
  const a: Attached = { pty, term, rawFile, exited: null, bytes: 0 }
  pty.onData((d) => {
    a.bytes += Buffer.byteLength(d)
    appendFileSync(rawFile, d)
    term.write(d)
  })
  pty.onExit((e) => {
    a.exited = e
    log(`[${tag}] pty exited code=${e.exitCode} signal=${e.signal ?? ''}`)
  })
  log(`[${tag}] spawned attach pid=${pty.pid}`)
  return a
}

function flush(term: Terminal): Promise<void> {
  return new Promise((resolve) => term.write('', resolve))
}

async function waitForScreen(a: Attached, pattern: RegExp, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    await flush(a.term)
    if (pattern.test(screenText(a.term))) return true
    if (a.exited) return false
    await sleep(250)
  }
  return false
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function snapshot(a: Attached, label: string): Promise<void> {
  await flush(a.term)
  const text = screenText(a.term)
  writeFileSync(`${a.rawFile}.${label}.screen.txt`, text)
  log(`snapshot ${label} (${a.bytes} bytes so far):\n----8<----\n${text}\n----8<----`)
}

async function cmdAttach(id: string, tag: string, scenarioFile: string): Promise<void> {
  const steps = JSON.parse(readFileSync(scenarioFile, 'utf8')) as Step[]
  const a = attach(id, tag)
  for (const step of steps) {
    if ('wait' in step) await sleep(step.wait)
    else if ('write' in step) {
      log(`[${tag}] write ${JSON.stringify(step.write)}`)
      a.pty.write(step.write)
    } else if ('waitFor' in step) {
      const ok = await waitForScreen(a, new RegExp(step.waitFor), step.timeout)
      log(`[${tag}] waitFor /${step.waitFor}/ -> ${ok ? 'FOUND' : 'TIMEOUT'}`)
    } else if ('snapshot' in step) await snapshot(a, step.snapshot)
    else if ('agents' in step) await printAgents(step.agents)
    else if ('resize' in step) {
      log(`[${tag}] resize to ${step.resize[0]}x${step.resize[1]}`)
      a.pty.resize(step.resize[0], step.resize[1])
      a.term.resize(step.resize[0], step.resize[1])
    }
    else if ('kill' in step) {
      const sig = step.signal ?? 'SIGHUP'
      log(`[${tag}] killing pty pid=${a.pty.pid} with ${sig} (SIGHUP = like closing a terminal window)`)
      a.pty.kill(sig)
      await sleep(1500)
      if (!a.exited) {
        log(`[${tag}] still alive after SIGHUP, sending SIGKILL`)
        a.pty.kill('SIGKILL')
        await sleep(500)
      }
    }
  }
  if (!a.exited) {
    a.pty.kill('SIGHUP')
    await sleep(1000)
  }
  log(`[${tag}] done; raw output in ${a.rawFile}`)
}

async function cmdMulti(id: string, tag: string, text: string): Promise<void> {
  const a = attach(id, `${tag}-A`)
  await waitForScreen(a, /\S/, 20_000)
  await sleep(4000)
  await snapshot(a, 'A-alone')
  const b = attach(id, `${tag}-B`)
  await sleep(8000)
  await snapshot(a, 'A-after-B')
  await snapshot(b, 'B-after-B')
  log(`A exited? ${JSON.stringify(a.exited)}  B exited? ${JSON.stringify(b.exited)}`)
  const bytesA = a.bytes
  log(`[${tag}-B] write ${JSON.stringify(text)}`)
  b.pty.write(text)
  await sleep(25_000)
  await snapshot(a, 'A-after-write')
  await snapshot(b, 'B-after-write')
  log(`A received ${a.bytes - bytesA} bytes after B's write`)
  log(`A exited? ${JSON.stringify(a.exited)}  B exited? ${JSON.stringify(b.exited)}`)
  for (const x of [a, b]) if (!x.exited) x.pty.kill('SIGHUP')
  await sleep(1500)
  await printAgents('after-multi')
}

async function cmdReplay(file: string, cols: number, rows: number): Promise<void> {
  const term = new Terminal({ cols, rows, allowProposedApi: true })
  await new Promise<void>((resolve) => term.write(readFileSync(file), resolve))
  console.log(screenText(term))
}

async function cmdWatch(nameOrId: string, seconds: number): Promise<void> {
  let last = ''
  const t0 = Date.now()
  while (Date.now() - t0 < seconds * 1000) {
    const all = await listAgents(true)
    const e = all.find((x) => x.id === nameOrId || x.name === nameOrId)
    const cur = e ? fmtAgent(e) : '(absent)'
    if (cur !== last) {
      log(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${cur}`)
      last = cur
    }
    await sleep(1000)
  }
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2)
  switch (cmd) {
    case 'start': {
      const [name, cwd, prompt, settings] = args
      if (!name?.startsWith(NAME_PREFIX)) throw new Error(`name must start with ${NAME_PREFIX}`)
      const r = await run(
        [
          '--bg',
          '-n',
          name,
          '--model',
          'haiku',
          '--permission-mode',
          'bypassPermissions',
          '--settings',
          settings ?? SESSION_SETTINGS,
          prompt
        ],
        { cwd, timeoutMs: 90_000 }
      )
      log(`start exit=${r.code} in ${r.ms}ms\nstdout: ${r.stdout.trim()}\nstderr: ${r.stderr.trim()}`)
      break
    }
    case 'agents':
      for (const e of await listAgents(args[0] === '--all')) console.log(JSON.stringify(e))
      break
    case 'watch':
      await cmdWatch(args[0], Number(args[1] ?? 60))
      break
    case 'attach':
      await cmdAttach(args[0], args[1], args[2])
      break
    case 'multi':
      await cmdMulti(args[0], args[1], JSON.parse(`"${args[2]}"`) as string)
      break
    case 'replay':
      await cmdReplay(args[0], Number(args[1] ?? COLS), Number(args[2] ?? ROWS))
      break
    case 'stop': {
      const all = await listAgents(true)
      if (!all.some((e) => e.id === args[0])) throw new Error(`refusing to stop non-spike session ${args[0]}`)
      const r = await run(['stop', args[0]], { timeoutMs: 30_000 })
      log(`stop exit=${r.code} in ${r.ms}ms stdout=${r.stdout.trim()} stderr=${r.stderr.trim()}`)
      break
    }
    default:
      throw new Error(`unknown command: ${cmd ?? '(none)'}`)
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err)
    process.exit(1)
  }
)
