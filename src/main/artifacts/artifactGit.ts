import { execFile } from 'node:child_process'
import { open, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { recordExec } from '../execStats'

/**
 * Artifact 由 app 代写并提交到集成目录（检出主工作分支的目录，TK-339）：
 * - 持有 `<git common dir>/flagship-artifact.lock`（原子创建；先取自己的锁再检查发布锁，与 release.sh「先写发布锁再等 artifact 锁」配对，不会互相卡死）；
 * - 集成目录存在 MERGE_HEAD（reviewer 正在合并）或有 `flagship-release.lock`（发布同步中）这类**暂时性**原因：放开锁，指数退避后重试，总等待上限约 10 分钟，超时报错；
 *   集成目录检出的不是主工作分支这类**不会自己消失**的原因：立即报错并写明下一步（TK-531，不再等 10 分钟、也不让 MCP 侧显示成超时）；
 * - 只 `git add` / `git commit` 涉及的路径；不 push，不加 --no-verify（钩子对 md / json 跳过 eslint / typecheck，但仍会做敏感信息扫描，命中则提交失败）。
 */

export const ARTIFACT_LOCK = 'flagship-artifact.lock'
export const RELEASE_LOCK = 'flagship-release.lock'
/** 锁文件超过这个时间仍在，视为上次进程崩溃遗留，直接清除 */
export const STALE_LOCK_MS = 30 * 60_000
export const DEFAULT_WAIT_LIMIT_MS = 10 * 60_000

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

export interface ArtifactGitDeps {
  /** 执行 git（不抛错，返回退出码） */
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** 等待时回调（记日志 / 告知调用方在等什么） */
  onWait?: (reason: string, delayMs: number) => void
}

export const realGit =
  (env: () => NodeJS.ProcessEnv = () => process.env) =>
  (cwd: string, args: readonly string[]): Promise<GitResult> =>
    new Promise((resolve) => {
      recordExec(`git:${args[0] ?? ''}`)
      execFile('git', [...args], { cwd, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: { ...env(), LC_ALL: 'C' } }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err?.message ?? '') })
      })
    })

export const realArtifactGitDeps = (env?: () => NodeJS.ProcessEnv): ArtifactGitDeps => ({
  git: realGit(env),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now()
})

const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false
  )

async function mustGit(deps: ArtifactGitDeps, cwd: string, args: readonly string[]): Promise<string> {
  const r = await deps.git(cwd, args)
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout
}

/** 集成目录当前不能提交的原因；permanent = 不会自己消失（等多久都一样），调用方应立即报错而不是退避等待。 */
export interface BlockedInfo {
  reason: string
  permanent: boolean
}

/** 集成目录当前不能提交的原因（发布同步 / 正在合并 / 主工作分支没检出）；可以提交返回 undefined。 */
export async function blockedInfo(repo: string, mainBranch: string, commonDir: string, deps: ArtifactGitDeps): Promise<BlockedInfo | undefined> {
  if (await exists(join(commonDir, RELEASE_LOCK))) return { reason: '发布脚本正在同步主工作分支（flagship-release.lock）', permanent: false }
  const mergeHead = (await deps.git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'])).stdout.trim()
  if (mergeHead && (await exists(mergeHead))) return { reason: '集成目录正在合并（MERGE_HEAD）', permanent: false }
  const branch = (await deps.git(repo, ['branch', '--show-current'])).stdout.trim()
  if (branch !== mainBranch) {
    return { reason: `集成目录 ${repo} 当前不在主工作分支 ${mainBranch}（是 ${branch || '游离 HEAD'}）；请在该目录切回 ${mainBranch}，或把它检出的分支换走后重试`, permanent: true }
  }
  return undefined
}

/** 同 blockedInfo，只要原因文字。 */
export async function blockedReason(repo: string, mainBranch: string, commonDir: string, deps: ArtifactGitDeps): Promise<string | undefined> {
  return (await blockedInfo(repo, mainBranch, commonDir, deps))?.reason
}

/** 原子创建 artifact 锁（`wx`）；已被占用返回 false（超过 STALE_LOCK_MS 的遗留锁顺带清除，下次再取）。 */
export async function tryAcquire(lock: string, now: number): Promise<boolean> {
  try {
    const fh = await open(lock, 'wx')
    await fh.writeFile(`${process.pid} ${new Date(now).toISOString()}\n`)
    await fh.close()
    return true
  } catch {
    // 遗留锁（进程崩溃）：超时后清除
    const st = await stat(lock).catch(() => undefined)
    if (st && now - st.mtimeMs > STALE_LOCK_MS) {
      const owner = await readFile(lock, 'utf8').catch(() => '')
      console.warn(`[artifact] 清除遗留的 ${ARTIFACT_LOCK}（${owner.trim()}）`)
      await unlink(lock).catch(() => undefined)
    }
    return false
  }
}

/** 本进程内对同一个仓库的提交串行执行 */
const chains = new Map<string, Promise<unknown>>()

/**
 * 在集成目录可提交时持锁执行 fn：取得 artifact 锁后检查发布锁 / MERGE_HEAD / 当前分支，不满足则放开锁、退避重试（1s 起倍增、单次上限 60s），
 * 超过 waitLimitMs 报错；不会自己消失的原因（主工作分支不在集成目录）立即报错。
 */
export function withArtifactLock<T>(repo: string, mainBranch: string, fn: () => Promise<T>, deps: ArtifactGitDeps, waitLimitMs = DEFAULT_WAIT_LIMIT_MS): Promise<T> {
  const run = async (): Promise<T> => {
    const commonDir = (await mustGit(deps, repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
    const lock = join(commonDir, ARTIFACT_LOCK)
    const start = deps.now()
    let delay = 1000
    for (;;) {
      let reason: string
      if (await tryAcquire(lock, deps.now())) {
        const blocked = await blockedInfo(repo, mainBranch, commonDir, deps).catch((e: unknown): BlockedInfo => ({ reason: e instanceof Error ? e.message : String(e), permanent: false }))
        if (blocked === undefined) {
          try {
            return await fn()
          } finally {
            await unlink(lock).catch(() => undefined)
          }
        }
        await unlink(lock).catch(() => undefined)
        if (blocked.permanent) throw new Error(`集成目录不能提交 artifact：${blocked.reason}`)
        reason = blocked.reason
      } else reason = '另一个 artifact 写入正在进行（flagship-artifact.lock）'
      const waited = deps.now() - start
      if (waited + delay > waitLimitMs) throw new Error(`集成目录暂时不能提交 artifact，已等待 ${Math.round(waited / 1000)} 秒：${reason}`)
      deps.onWait?.(reason, delay)
      await deps.sleep(delay)
      delay = Math.min(delay * 2, 60_000)
    }
  }
  const prev = chains.get(repo) ?? Promise.resolve()
  const next = prev.then(run, run)
  chains.set(
    repo,
    next.catch(() => undefined)
  )
  return next
}

/**
 * 只提交给定路径（相对仓库根，按字面匹配，不展开通配符）；这些路径没有变化时不提交，返回 undefined；否则返回新提交 sha。
 * 磁盘上已不存在的路径（删除 / 改名的旧路径）从索引移除后一并提交。
 */
export async function commitPaths(repo: string, paths: readonly string[], message: string, deps: ArtifactGitDeps): Promise<string | undefined> {
  const list = [...new Set(paths)]
  if (list.length === 0) return undefined
  const lit = ['--literal-pathspecs']
  const onDisk: string[] = []
  const gone: string[] = []
  for (const p of list) ((await exists(join(repo, p))) ? onDisk : gone).push(p)
  if (onDisk.length > 0) await mustGit(deps, repo, [...lit, 'add', '-A', '--', ...onDisk])
  if (gone.length > 0) await mustGit(deps, repo, [...lit, 'rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...gone])
  // 提交的路径：在磁盘上，或在 HEAD 里（被删除 / 移走）；两者都不是的（从未存在）跳过
  const inHead = async (p: string): Promise<boolean> => (await deps.git(repo, [...lit, 'cat-file', '-e', `HEAD:${p}`])).code === 0
  const commitList = [...onDisk]
  for (const p of gone) if (await inHead(p)) commitList.push(p)
  if (commitList.length === 0) return undefined
  const diff = await deps.git(repo, [...lit, 'diff', '--cached', '--quiet', '--', ...commitList])
  if (diff.code === 0) return undefined
  await mustGit(deps, repo, [...lit, 'commit', '-q', '-m', message, '--', ...commitList])
  return (await mustGit(deps, repo, ['rev-parse', 'HEAD'])).trim()
}

/** git mv（目标目录不存在时先建好由调用方负责）；源文件未被跟踪时报错由调用方回退为普通移动。 */
export async function gitMove(repo: string, from: string, to: string, deps: ArtifactGitDeps): Promise<void> {
  await mustGit(deps, repo, ['--literal-pathspecs', 'mv', '--', from, to])
}

/** 路径是否已被 git 跟踪 */
export async function isTracked(repo: string, path: string, deps: ArtifactGitDeps): Promise<boolean> {
  const r = await deps.git(repo, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path])
  return r.code === 0
}
