import { execBounded, type BoundedExecError } from '../proc/boundedExec'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { recordExec } from '../execStats'
import { killProcessTree } from '../proc/killTree'

/**
 * 登记 app 启动的检查 / 审查进程组：app 意外退出后，独立进程组里的命令会继续跑，重启时据此结束它们。
 * 只结束能确认是自己启动的：组长还在时核对启动时间；组长已退出时核对进程的工作目录在合并目录里。
 */
interface Marker {
  pid: number
  /** 启动时间（毫秒） */
  at: number
  /** 进程和后代环境里的标记（见 proc/killTree.ts）；审查进程没有 */
  token?: string
  /** 命令的工作目录；一个登记目录里放多条时记下来（见 markIn） */
  cwd?: string
}

/** 进程启动的同一刻调用，同步落盘：写完之前 app 退出的窗口尽量小。 */
export const markProcess = (file: string, pid: number, at: number, token?: string): void => writeFileSync(file, JSON.stringify({ pid, at, token } satisfies Marker))
export const clearMarker = (file: string): void => rmSync(file, { force: true })

const run = async (cmd: string, args: string[]): Promise<string> => {
  recordExec(cmd)
  try {
    return (await execBounded(cmd, args, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })).stdout
  } catch (e) {
    return (e as Partial<BoundedExecError>).stdout ?? '' // lsof 有进程查不到时以 1 退出，仍有输出
  }
}

interface Proc {
  pid: number
  startedAt: number
}

async function groupMembers(pgid: number): Promise<Proc[]> {
  const out: Proc[] = []
  for (const line of (await run('ps', ['-axo', 'pid=,pgid=,lstart='])).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)
    if (m && Number(m[2]) === pgid) out.push({ pid: Number(m[1]), startedAt: Date.parse(m[3]) })
  }
  return out
}

/** ps 的启动时间只精确到秒 */
const START_TOLERANCE_MS = 5000

async function ours(m: Marker, members: readonly Proc[], dir: string): Promise<boolean> {
  const leader = members.find((p) => p.pid === m.pid)
  if (leader) return Math.abs(leader.startedAt - m.at) <= START_TOLERANCE_MS
  const root = await realpath(dir).catch(() => dir)
  const cwds = (await run('lsof', ['-a', '-p', members.map((p) => p.pid).join(','), '-d', 'cwd', '-Fn'])).split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1))
  return cwds.some((c) => c === root || c.startsWith(`${root}/`))
}

/** 有进程的工作目录在 dir 里时说明是哪些；查不了也算在用。 */
export async function processesIn(dir: string): Promise<string | undefined> {
  const root = await realpath(dir).catch(() => dir)
  const lines = (await run('lsof', ['-w', '-d', 'cwd', '-Fpn'])).split('\n')
  if (!lines.some((l) => l.startsWith('n'))) return '查不到有没有进程在用这个目录'
  const pids = new Set<string>()
  let pid = ''
  for (const l of lines) {
    if (l.startsWith('p')) pid = l.slice(1)
    else if (l === `n${root}` || l.startsWith(`n${root}/`)) pids.add(pid)
  }
  return pids.size > 0 ? `有进程在用这个目录（pid ${[...pids].join('、')}）` : undefined
}

/** 结束上次 app 退出时留下的进程，等它们真的退出（最多约 3 秒）。返回是否结束过。 */
export async function killLeftover(file: string, dir: string): Promise<boolean> {
  let m: Marker
  try {
    m = JSON.parse(readFileSync(file, 'utf8')) as Marker
  } catch {
    return false
  }
  let pgid: number | undefined
  if (Number.isInteger(m.pid) && m.pid > 1) {
    const members = await groupMembers(m.pid)
    if (members.length > 0 && (await ours(m, members, dir))) pgid = m.pid
  }
  // 标记本身就能确认身份：组长退出、进程组也没了时，单独成组的后代靠它找到
  const killed = killProcessTree({ pgid, token: m.token })
  if (pgid !== undefined) for (let i = 0; i < 30 && (await groupMembers(pgid)).length > 0; i++) await new Promise((r) => setTimeout(r, 100))
  clearMarker(file)
  return killed
}

/**
 * 同时可能有多条命令在跑的（直改检查、初始化脚本）：markers 目录里每条一个文件。
 * 返回这条登记的文件，命令结束后用 clearMarker 清掉。登记失败只告警，不影响命令执行。
 */
export function markIn(markers: string, m: { pid: number; cwd: string; token?: string }): string {
  const file = join(markers, `${randomUUID()}.json`)
  try {
    mkdirSync(markers, { recursive: true })
    writeFileSync(file, JSON.stringify({ ...m, at: Date.now() } satisfies Marker))
  } catch (e) {
    console.warn(`[进程登记] 写 ${file} 失败：${e instanceof Error ? e.message : String(e)}`)
  }
  return file
}

/** 只结束还没跑完的命令自己的进程组：组长已经退出 = 命令跑完了，留下的后台进程是它有意启动的。 */
async function killUnfinishedGroup(file: string, m: Marker): Promise<void> {
  const members = await groupMembers(m.pid)
  const leader = members.find((p) => p.pid === m.pid)
  if (leader && m.pid > 1 && Math.abs(leader.startedAt - m.at) <= START_TOLERANCE_MS) {
    try {
      process.kill(-m.pid, 'SIGKILL')
    } catch {
      /* 已经退出 */
    }
  }
  clearMarker(file)
}

/**
 * 重启后结束 markers 里登记的残留。
 * tree：连同全部后代（检查命令）；group：只结束没跑完的脚本的进程组（初始化脚本可能有意启动后台服务）。
 * skip：本进程正在跑的登记（项目关了又开时，上一轮的命令可能还在跑）。
 */
export async function killLeftoversIn(markers: string, mode: 'tree' | 'group', skip?: ReadonlySet<string>): Promise<void> {
  for (const name of await readdir(markers).catch(() => [])) {
    const file = join(markers, name)
    if (skip?.has(file)) continue
    let m: Marker
    try {
      m = JSON.parse(readFileSync(file, 'utf8')) as Marker
    } catch {
      clearMarker(file)
      continue
    }
    if (mode === 'tree') await killLeftover(file, m.cwd ?? markers)
    else await killUnfinishedGroup(file, m)
  }
}
