import { execFileSync } from 'node:child_process'
import { recordExec } from '../execStats'

/**
 * 结束检查命令的全部后代（本机看板 TK-575）。
 *
 * 只结束检查命令的进程组不够：Playwright 启动的 Electron 单独成组，结束父进程后它还活着。两种办法认人：
 * - 父子关系：组里还有进程时，先列出全部后代再一起结束（结束父进程后就查不到了）；
 * - 环境变量标记：命令正常结束、app 重启后父子关系已经断了，靠启动时给它的一次性标记认出残留。
 *   标记是随机值，不会认到用户正在用的 Flagship 或别处的测试。系统自带程序（如 /bin/sh）的环境读不到，只靠父子关系。
 *
 * 用同步实现：app 退出时中止检查，等不到异步回调。
 */
export const CHECK_TOKEN_ENV = 'FLAGSHIP_CHECK_TOKEN'

interface Row {
  pid: number
  ppid: number
  pgid: number
}

/** 一轮结束不干净（结束的同时又拉起了新进程）时再列一次的上限 */
const MAX_ROUNDS = 5

const ps = (args: string[]): string => {
  recordExec('ps')
  try {
    return execFileSync('ps', args, { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return ''
  }
}

/** 全部活着的进程（不含僵尸）。 */
function table(): Row[] {
  const rows: Row[] = []
  for (const line of ps(['-axo', 'pid=,ppid=,pgid=,stat=']).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/.exec(line)
    if (m && !m[4].startsWith('Z')) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]) })
  }
  return rows
}

function tokenPids(token: string): number[] {
  const args = process.platform === 'darwin' ? ['-axEww', '-o', 'pid=,command='] : ['axeww', '-o', 'pid=,command=']
  const needle = `${CHECK_TOKEN_ENV}=${token}`
  return ps(args)
    .split('\n')
    .filter((l) => l.includes(needle))
    .map((l) => Number.parseInt(l, 10))
}

function targets(pgid: number | undefined, token: string | undefined): number[] {
  const rows = table()
  const live = new Set(rows.map((r) => r.pid))
  const found = new Set<number>(token ? tokenPids(token).filter((p) => live.has(p)) : [])
  if (pgid !== undefined) for (const r of rows) if (r.pgid === pgid) found.add(r.pid)
  // Set 在遍历时新增的元素也会被遍历到，一次走完整棵树
  for (const pid of found) for (const r of rows) if (r.ppid === pid) found.add(r.pid)
  return [...found].filter((p) => p > 1 && p !== process.pid)
}

/**
 * 结束进程组 `pgid` 的全部成员与后代，以及带 `token` 标记的进程。返回是否结束过。
 * 调用方负责确认进程组确实是自己启动的。
 */
export function killProcessTree(o: { pgid?: number; token?: string }): boolean {
  let killed = false
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const pids = targets(o.pgid, o.token)
    if (pids.length === 0) break
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL')
        killed = true
      } catch {
        /* 已经退出 */
      }
    }
  }
  return killed
}
