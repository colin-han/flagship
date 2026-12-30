import { execBounded } from './proc/boundedExec'
import { recordExec } from './execStats'

/** 一个进程的快照（来自 `ps`）。 */
export interface ProcInfo {
  pid: number
  ppid: number
  pgid: number
  /** 已运行毫秒数 */
  elapsedMs: number
  /** 瞬时 CPU 占用百分比（ps 的 %cpu，多核可超过 100） */
  cpu: number
  command: string
}

/** `ps` 的 etime 字段：`[[dd-]hh:]mm:ss` → 毫秒；格式不对返回 undefined。 */
export function parseEtime(s: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim())
  if (!m) return undefined
  const [, d, h, mi, se] = m
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60 + Number(se)) * 1000
}

/** 解析 `ps -axo pid=,ppid=,pgid=,etime=,pcpu=,command=` 的输出；坏行跳过。 */
export function parsePs(out: string): ProcInfo[] {
  const procs: ProcInfo[] = []
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(.*\S)\s*$/.exec(line)
    if (!m) continue
    const elapsedMs = parseEtime(m[4])
    if (elapsedMs === undefined) continue
    procs.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), elapsedMs, cpu: Number(m[5]), command: m[6] })
  }
  return procs
}

/** 默认排除的常驻子进程（MCP server、语言服务、防休眠等）：命令里包含任一子串就不算"长时间运行的命令"。 */
export const DEFAULT_LONGRUN_EXCLUDE: readonly string[] = [
  'claude-mermaid',
  'tsserver',
  'typescript-language-server',
  'language-server',
  'mcp-server',
  '@modelcontextprotocol',
  ' --mcp',
  'mcp-remote',
  'playwright-mcp',
  // npx 形式的 MCP 服务（本机看板 TK-27）：`npx @playwright/mcp@latest`、`npx @browsermcp/mcp@latest` 等，含 `mcp@` 即命中；
  // `@playwright/mcp` 与上面的 playwright-mcp 合并保留，`browsermcp` / `browser-mcp` 是浏览器 MCP 的两种包名写法
  '@playwright/mcp',
  'mcp@',
  'browsermcp',
  'browser-mcp',
  // 防休眠常驻进程（本机看板 TK-27）
  'caffeinate',
  // git 文件系统监视守护进程（TK-550）：仓库里跑 git 时自动拉起的常驻后台服务，不是用户命令。
  // 它被 `sh -c exec … ; wait …` 包装时，包装壳的命令行也含这段，整棵子树一起跳过。
  'fsmonitor--daemon',
  // 语言服务器类常驻进程（TK-195）：按子串匹配。刻意不用裸的 'lsp'（路径 / 参数里常有 lsp 字样，如测试命令 `vitest tests/lsp/…`），
  // 而是要求 lsp 作为独立单词（前后有空格，如 `demo.js lsp --class …`）或带 `--class lsp-` 前缀，以及各语言服务器的专有名字。
  ' lsp ',
  '--class lsp-',
  'jdtls',
  'eclipse.jdt.ls',
  'pylsp',
  'gopls',
  'rust-analyzer',
  'clangd',
  'solargraph'
]

/** 统一判定（TK-195 / TK-281 / 本机看板 TK-27 同一份名单）：常驻进程（MCP 服务 / 语言服务 / 防休眠 / npx 缓存）不算"长时间运行"。 */
export function isLongRunExcluded(command: string, exclude: readonly string[] = DEFAULT_LONGRUN_EXCLUDE): boolean {
  return matches(command, exclude) || isNpxResident(command)
}

const matches = (command: string, patterns: readonly string[]): boolean => patterns.some((p) => p !== '' && command.includes(p))

/**
 * npx 临时安装目录里启动的进程（TK-281）：claude CLI 用 `npx` 拉起 MCP 服务器时，命令行形如
 * `node /Users/<u>/.npm/_npx/<hash>/node_modules/.bin/claude-mermaid`（有的包不带 .bin/，直接指向
 * `node_modules/<pkg>/dist/index.js`），不含 mcp-server 等任何名单特征。`_npx/<hash>` 是 npx 的包缓存目录，
 * 由 npx 自动生成，正常命令不会从那里跑，所以按目录特征整体视为常驻服务、排除出"命令长时间运行"。
 */
export const isNpxResident = (command: string): boolean => command.includes('.npm/_npx/')

/** 僵尸进程（已死、等父进程回收，ps 里显示 `<defunct>`）：报"长时间运行、可终止"没有意义（TK-281）。 */
const isZombie = (command: string): boolean => command.includes('<defunct>')

/**
 * root 进程的子孙进程（不含 root 自己）。命中排除列表的进程连同它的整棵子树一起跳过
 * （MCP server 启动的 helper 也不算）。
 */
export function descendantsOf(procs: readonly ProcInfo[], rootPid: number, exclude: readonly string[] = DEFAULT_LONGRUN_EXCLUDE): ProcInfo[] {
  const children = new Map<number, ProcInfo[]>()
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p])
  const out: ProcInfo[] = []
  const seen = new Set<number>([rootPid])
  const walk = (pid: number): void => {
    for (const c of children.get(pid) ?? []) {
      if (seen.has(c.pid)) continue
      seen.add(c.pid)
      if (isLongRunExcluded(c.command, exclude) || isZombie(c.command)) continue
      out.push(c)
      walk(c.pid)
    }
  }
  walk(rootPid)
  return out
}

/**
 * 一段命令里真正要报的命令：去掉段首的 `export …` / `local …` 等变量设置（整段都不报）、
 * 命令前缀式赋值 `FOO=bar cmd`（只取 cmd），纯赋值段返回 undefined。值不会留在返回结果里。
 */
function commandOfSegment(segment: string): string | undefined {
  const s = segment.trim()
  if (/^(export|local|declare|typeset|readonly)(\s|$)/.test(s)) return undefined
  // 前缀赋值：NAME=value（value 可带单 / 双引号）反复剥离
  const rest = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, '').replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)$/, '')
  return rest.trim() || undefined
}

/**
 * 从一段 shell 文本里取第一个真正的命令：按 `&&` / `;` / 换行切段，跳过变量设置、纯赋值段与 `cd …`（TK-550）。
 * 拿不到返回 undefined。
 */
export function realCommand(text: string): string | undefined {
  for (const seg of text.split(/\s*(?:&&|;|\n)\s*/)) {
    const cmd = commandOfSegment(seg)
    if (cmd && !/^cd(\s|$)/.test(cmd)) return cmd
  }
  return undefined
}

/**
 * Claude Code Bash 工具的包装壳：`zsh -c source <shell-snapshot> && … && eval '<真实命令>' < /dev/null && pwd -P >| …`。
 * 取 eval 里的真实命令（跳过赋值与开头的 cd …），拿不到返回 undefined。
 */
export function unwrapShellCommand(command: string): string | undefined {
  const words = command.trim().split(/\s+/)
  if (!/^(ba|z)?sh$/.test((words[0] ?? '').slice((words[0] ?? '').lastIndexOf('/') + 1)) || !words.includes('-c')) return undefined
  const m = /\beval\s+(?:'((?:[^']|'\\'')*)'|"((?:[^"\\]|\\.)*)")/.exec(command)
  const inner = (m?.[1] ?? m?.[2])?.replace(/'\\''/g, "'").trim()
  if (!inner) return undefined
  return realCommand(inner)
}

/**
 * 取值的短选项（其后紧跟的词是值，不是位置参数），如 `tail -n 0`、`curl -o out URL`。
 * 不含 -c / -f：`sh -c` 与 `tail -f` 里它们是开关，文件查看命令本身取最后一个位置参数，不受 `tail -c N` 影响。
 */
const VALUE_OPTS = new Set(['-n', '-o', '-e', '-m', '-A', '-B', '-C', '-d', '-p', '-t', '-H', '-X', '-u'])
/** 跟随 / 查看文件的命令：摘要取被查看的文件名（最后一个位置参数）。 */
const FILE_CMDS = new Set(['tail', 'less', 'head'])

/** 把参数拆成位置参数与选项，跳过取值选项后面的值。 */
function argsOf(args: string[]): { positionals: string[]; flags: string[] } {
  const positionals: string[] = []
  const flags: string[] = []
  for (let i = 0; i < args.length; i++) {
    const w = args[i] ?? ''
    if (!w.startsWith('-')) {
      positionals.push(w)
      continue
    }
    flags.push(w)
    if (VALUE_OPTS.has(w)) i++
  }
  return { positionals, flags }
}

/**
 * 命令摘要：程序名 + 关键参数，超长截断；如 `pnpm test:changed`、`tail -F perf-cube.log`。包装壳取真实命令。
 * - 解释器（node / sh 等）取脚本名；
 * - tail / less / head 取被查看的文件名（去路径），tail 带上 -f / -F（是否跟随）；
 * - 其他命令取第一个位置参数（跳过取值选项的值）。
 */
export function summarizeCommand(command: string, max = 60): string {
  const real = unwrapShellCommand(command)
  if (real) return summarizeCommand(real, max)
  // 没有可报的命令（整段都是变量赋值）：不回显任何赋值内容，避免把 token 之类的值写进日志 / 通知（TK-550）
  const cmd = realCommand(command)
  if (cmd === undefined) return '（仅变量赋值）'
  return summarizeWords(cmd, max)
}

/** 单条命令（已去掉包装壳与变量设置）的摘要。 */
function summarizeWords(command: string, max: number): string {
  const words = command.trim().split(/\s+/)
  const base = (w: string): string => w.slice(w.lastIndexOf('/') + 1)
  let head = base(words[0] ?? '')
  let args = words.slice(1)
  // node / python / sh 之类的解释器：摘要取脚本名
  if (/^(node|python3?|bash|sh|zsh|ruby)$/.test(head) && args[0] && !args[0].startsWith('-')) {
    head = `${head} ${base(args[0])}`
    args = args.slice(1)
  }
  const { positionals, flags } = argsOf(args)
  let parts: string[]
  if (FILE_CMDS.has(head)) {
    const follow = head === 'tail' ? flags.find((f) => f === '-f' || f === '-F') : undefined
    const file = positionals.at(-1)
    parts = [head, ...(follow ? [follow] : []), ...(file ? [base(file)] : [])]
  } else {
    parts = [head, ...positionals.slice(0, 1)]
  }
  const s = parts.join(' ')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export interface LongRunning {
  pid: number
  pgid: number
  summary: string
  command: string
  minutes: number
  /** 命令和它全部子进程的 CPU 占用合计（TK-635） */
  cpu: number
  /** 开始时间（毫秒时间戳，按快照时刻推算） */
  startedAt: number
  /** 合并进来的子孙进程数（同一条命令的进程链只报最上层，TK-163）；没有为 0 / 缺省 */
  merged?: number
}

/** 一个进程连同它全部子进程的 CPU 占用。不套用排除列表：命令自己启动的常驻辅助进程也是它在干活。 */
function treeCpu(procs: readonly ProcInfo[], p: ProcInfo): number {
  const total = descendantsOf(procs, p.pid, []).reduce((sum, c) => sum + c.cpu, p.cpu)
  return Math.round(total * 10) / 10
}

/**
 * root 的子孙进程里运行超过 minMs 的命令（按运行时间从长到短）。
 * 同一条命令的进程链（包装壳 / pnpm / vitest / esbuild）只返回每棵子树最上层的那个（TK-163）；终止它仍按整棵树走 killPlan。
 */
export function longRunning(procs: readonly ProcInfo[], rootPid: number, minMs: number, exclude: readonly string[], now: number): LongRunning[] {
  const long = descendantsOf(procs, rootPid, exclude).filter((p) => p.elapsedMs >= minMs && !isZombie(p.command))
  const longPids = new Set(long.map((p) => p.pid))
  const byPid = new Map(procs.map((p) => [p.pid, p]))
  // 祖先（root 之下）也在结果里：本进程并入那棵子树，不单独返回
  const topOf = (p: ProcInfo): number => {
    let top = p.pid
    for (let cur = byPid.get(p.ppid), n = 0; cur && cur.pid !== rootPid && n < 1000; cur = byPid.get(cur.ppid), n++) if (longPids.has(cur.pid)) top = cur.pid
    return top
  }
  const merged = new Map<number, number>()
  for (const p of long) {
    const top = topOf(p)
    if (top !== p.pid) merged.set(top, (merged.get(top) ?? 0) + 1)
  }
  return long
    .filter((p) => topOf(p) === p.pid)
    .sort((a, b) => b.elapsedMs - a.elapsedMs)
    .map((p) => ({
      pid: p.pid,
      pgid: p.pgid,
      summary: summarizeCommand(p.command),
      command: p.command.slice(0, 2000),
      minutes: Math.floor(p.elapsedMs / 60_000),
      cpu: treeCpu(procs, p),
      startedAt: now - p.elapsedMs,
      ...(merged.has(p.pid) ? { merged: merged.get(p.pid) } : {})
    }))
}

/** CPU 占用最高的 n 个进程（摘要，不含完整命令）。 */
export function topCpu(procs: readonly ProcInfo[], n: number): Array<{ pid: number; cpu: number; summary: string }> {
  return [...procs]
    .filter((p) => p.cpu > 0)
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, n)
    .map((p) => ({ pid: p.pid, cpu: p.cpu, summary: summarizeCommand(p.command) }))
}

/**
 * 终止一个命令的方案：只允许终止会话进程的子孙；
 * 命令自己有独立的进程组（pgid 不是会话进程的、也不是 app 的）时对整个进程组发信号；
 * 否则（与会话共用进程组，对组发信号会连会话一起杀掉）只终止该命令的进程树。
 */
export function killPlan(
  procs: readonly ProcInfo[],
  sessionPid: number,
  targetPid: number,
  selfPgid: number
): { kind: 'group'; pgid: number } | { kind: 'tree'; pids: number[] } | { kind: 'refuse'; reason: string } {
  const sessionProc = procs.find((p) => p.pid === sessionPid)
  const target = procs.find((p) => p.pid === targetPid)
  if (!sessionProc || !target) return { kind: 'refuse', reason: '进程已经不存在' }
  // 判断归属时不套用排除列表（用户明确要终止的就是它）。
  const tree = descendantsOf(procs, sessionPid, [])
  if (!tree.some((p) => p.pid === targetPid)) return { kind: 'refuse', reason: '该进程不是这个会话的子孙进程' }
  if (target.pgid !== sessionProc.pgid && target.pgid !== selfPgid && target.pgid > 1) return { kind: 'group', pgid: target.pgid }
  return { kind: 'tree', pids: [target.pid, ...descendantsOf(procs, target.pid, []).map((p) => p.pid)] }
}

/** 进程的父子关系（pid → ppid）：只取这两列，比完整快照快。失败时抛出。 */
export async function scanParents(timeoutMs = 3000): Promise<Map<number, number>> {
  recordExec('ps')
  const { stdout } = await execBounded('ps', ['-axo', 'pid=,ppid='], { maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs })
  return new Map([...stdout.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)].map((m) => [Number(m[1]), Number(m[2])]))
}

/** 默认的进程快照：`ps`（macOS / Linux 通用的 BSD 风格参数）。失败时抛出。 */
export async function scanProcesses(timeoutMs = 10_000): Promise<ProcInfo[]> {
  recordExec('ps')
  return parsePs((await execBounded('ps', ['-axo', 'pid=,ppid=,pgid=,etime=,pcpu=,command='], { maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs })).stdout)
}
