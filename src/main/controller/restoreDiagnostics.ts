/**
 * 恢复现场收集（TK-24）：恢复看门狗触发时，扫描数据目录与仓库 git 目录下的锁文件（`*.lock`、`index.lock`），
 * 用 lsof 找持有进程，再列出 git / claude / ssh 等相关进程。全部子进程调用带超时、失败静默降级——
 * 这是诊断路径（恢复已经卡了 60 秒），多花几秒没关系，绝不能再抛错或拖住恢复。
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import type { RestoreScene } from './restoreWatchdog'

const CMD_TIMEOUT_MS = 5_000
const DIR_SCAN_DEPTH = 3

/** 跑一条命令，超时 / 出错返回已有输出或空串（绝不抛出）。 */
function runOut(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: CMD_TIMEOUT_MS, killSignal: 'SIGKILL' }, (err, stdout) => resolve(err && !stdout ? '' : String(stdout)))
    } catch {
      resolve('')
    }
  })
}

/** 锁文件的一个命中：路径（+ 持有进程，lsof 找不到就省略）。 */
async function describeLock(path: string): Promise<string> {
  const out = await runOut('lsof', ['-Fp', '--', path])
  const pids = out
    .split('\n')
    .filter((l) => l.startsWith('p'))
    .map((l) => l.slice(1).trim())
    .filter((p) => p !== '' && /^\d+$/.test(p))
  if (pids.length === 0) return `${path}（lsof 没有发现持有进程）`
  const holders: string[] = []
  for (const pid of pids.slice(0, 3)) {
    const ps = await runOut('ps', ['-p', pid, '-o', 'pid=,etime=,comm='])
    holders.push(ps.trim().split('\n').filter((l) => l.trim() !== '').join(' / ') || `pid ${pid}`)
  }
  return `${path}（持有进程：${holders.join('；')}）`
}

/** 递归收集目录下的 `*.lock`（限深度，忽略符号链接）。 */
function scanLockFiles(root: string, depth: number, out: string[]): void {
  if (depth < 0 || out.length >= 50) return
  let entries: Dirent<string>[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = join(root, e.name)
    if (e.isDirectory()) {
      if (!e.isSymbolicLink()) scanLockFiles(p, depth - 1, out)
    } else if (e.name.endsWith('.lock')) {
      out.push(p)
    }
  }
}

/** 仓库的 git 目录（普通仓库是 `<repo>/.git`；worktree 的 .git 是文件，读 gitdir 指向真实目录）。 */
function gitDirsOf(repoPath: string): string[] {
  const dotGit = join(repoPath, '.git')
  try {
    if (!existsSync(dotGit)) return []
    const st = readdirSync(repoPath, { withFileTypes: true }).find((e) => e.name === '.git')
    if (st?.isFile()) {
      const line = readFileSync(dotGit, 'utf8').trim()
      const m = /^gitdir:\s*(.+)$/.exec(line)
      return m ? [m[1].trim()] : []
    }
    return [dotGit]
  } catch {
    return []
  }
}

/** 收集恢复现场：锁文件（数据目录 + 仓库 git 目录）与相关进程（git / claude / ssh）。 */
export async function collectRestoreScene(opts: { slug: string; dataDir: string; repoPath?: string; stage: string }): Promise<RestoreScene> {
  const lockPaths: string[] = []
  scanLockFiles(opts.dataDir, DIR_SCAN_DEPTH, lockPaths)
  for (const gitDir of gitDirsOf(opts.repoPath ?? '')) scanLockFiles(gitDir, 2, lockPaths)
  const locks: string[] = []
  for (const p of lockPaths.slice(0, 20)) locks.push(await describeLock(p))
  const ps = await runOut('ps', ['-axo', 'pid=,ppid=,etime=,comm='])
  const processes = ps
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && /git|claude|ssh/.test(l))
    .slice(0, 30)
  return { stage: opts.stage, locks, processes }
}
