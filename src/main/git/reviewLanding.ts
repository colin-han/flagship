import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { ARTIFACT_LOCK, LAND_LOCK_MARK, heldBySetup, RELEASE_LOCK, tryAcquire, type GitResult } from '../artifacts/artifactGit'
import { parseWorktreeList } from './integrationDir'

/**
 * reviewer 的合并落地（TK-514）：reviewer（或 app）在合并目录里从主工作分支最新提交切出合并临时分支 `review/TK-n-<时间戳>`，
 * `git merge --no-ff <任务分支>` 并跑完合并检查；验证通过后由 app 把主工作分支**快进**到合并临时分支的 HEAD。
 * 主工作目录（检出主工作分支的目录）全程只有这一步 `git merge --ff-only`，不会出现半合并、未验证的状态。
 *
 * 快进前提（任一不满足就不动主工作分支）：
 * - 没有 `flagship-release.lock`（发布脚本在同步 develop）；
 * - 拿到 `flagship-artifact.lock`（与 app 的文档入库互斥；持锁期间完成快进）；
 * - 主工作分支是该提交的祖先（验证期间主工作分支没有前进）；否则交给 reviewer 合入最新主工作分支后重新验证；
 * - 主工作目录没有进行中的合并，`ff-only` 没被未提交改动挡住。
 */

/** 固定前缀，指合并临时分支。 */
export const REVIEW_BRANCH_PREFIX = 'review/'

export interface LandingDeps {
  /** 执行 git（不抛错，返回退出码） */
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  exists: (path: string) => Promise<boolean>
  now: () => number
}

/** 快进被挡住的原因（等它解除后 app 自动重试）。 */
export type LandingBlock = 'release_lock' | 'artifact_lock' | 'dirty'

export type LandingResult =
  /** 已快进（或主工作分支早已是这个提交）；removed 是顺带删掉的合并临时分支 */
  | { kind: 'landed'; commit: string; removed: string[] }
  /** 验证期间主工作分支前进了：files 是主工作分支上新增的改动（相对两者的合并基点） */
  | { kind: 'stale'; main: string; files: string[] }
  | { kind: 'blocked'; block: LandingBlock; detail: string }
  /** 提交不存在等参数问题：直接报给 reviewer */
  | { kind: 'invalid'; message: string }

/** 和主仓库一起合入的子仓库（docs/requirements/multi-repo.md §3）：先全部确认能前进，再先于主仓库前进。 */
export interface LandingGroup {
  /** 每个仓库都能前进时返回 undefined；只读 */
  check: () => Promise<LandingResult | undefined>
  /** 前进；中途停下返回原因，已经前进的下次不重复 */
  move: () => Promise<LandingResult | undefined>
}

async function out(deps: LandingDeps, cwd: string, args: readonly string[]): Promise<string> {
  const r = await deps.git(cwd, args)
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout.trim()
}

const ok = async (deps: LandingDeps, cwd: string, args: readonly string[]): Promise<boolean> => (await deps.git(cwd, args)).code === 0

/** `git worktree list --porcelain` → 每个 worktree 的目录与检出的分支（detached 时没有 branch）。 */
export async function worktreeBranches(deps: LandingDeps, repo: string): Promise<{ dir: string; branch?: string }[]> {
  return parseWorktreeList(await out(deps, repo, ['worktree', 'list', '--porcelain']))
}

/** 检出着这个分支的目录现在能不能从 from 快进到 to；不能时返回原因。只读。 */
export async function checkoutBlock(deps: LandingDeps, dir: string, from: string, to: string): Promise<string | undefined> {
  const mergeHead = await out(deps, dir, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'])
  if (await deps.exists(mergeHead)) return `${dir} 正在合并（MERGE_HEAD）`
  const list = async (args: readonly string[]): Promise<string[]> => {
    const r = await deps.git(dir, args)
    if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${r.stderr.trim()}`)
    return r.stdout.split('\0').filter((f) => f !== '')
  }
  const incoming = await list(['diff', '--name-only', '--no-renames', '-z', from, to])
  const local = [...(await list(['diff', '--name-only', '--no-renames', '-z', 'HEAD'])), ...(await list(['ls-files', '--others', '--exclude-standard', '-z']))].map((f) => f.replace(/\/$/, ''))
  const hit = local.filter((l) => incoming.some((f) => f === l || f.startsWith(`${l}/`) || l.startsWith(`${f}/`)))
  return hit.length > 0 ? `${dir} 里没提交的改动会被覆盖：${hit.slice(0, 5).join('、')}${hit.length > 5 ? ' 等' : ''}` : undefined
}

/** 合并临时分支的名字：`review/TK-n-<yyyymmddHHMMSS>`。 */
export function reviewBranchName(taskId: string, now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${REVIEW_BRANCH_PREFIX}${taskId}-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

/** 合并临时分支对应的任务号；不是合并临时分支返回 undefined。 */
export function taskOfReviewBranch(branch: string): string | undefined {
  return /^review\/(TK-\d+)-/.exec(branch)?.[1]
}

/** 合并临时分支名里的时间戳（本机时间）= 开始合并的时间（毫秒）；取不到返回 undefined。 */
export function reviewBranchStartedAt(branch: string): number | undefined {
  const m = /^review\/TK-\d+-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(branch)
  if (!m) return undefined
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number)
  return new Date(y, mo - 1, d, h, mi, s).getTime()
}

/**
 * 删除一个合并临时分支：检出它的 worktree 先回到 detached（停在 `detachAt`），工作区不干净时不动它（返回 false）。
 * force：未合入的分支也删（`-D`）。
 */
export async function dropReviewBranch(deps: LandingDeps, repo: string, branch: string, detachAt: string, checkedOutIn: string | undefined): Promise<boolean> {
  if (checkedOutIn) {
    if ((await out(deps, checkedOutIn, ['status', '--porcelain', '--untracked-files=no'])) !== '') return false
    if (!(await ok(deps, checkedOutIn, ['switch', '--detach', detachAt]))) return false
  }
  return ok(deps, repo, ['branch', '-D', branch])
}

/**
 * 把主工作分支快进到 commit（reviewer 的合并临时分支验证通过后的 HEAD）。不抛错：所有结果都在返回值里。
 * 成功后删除已合入主工作分支的合并临时分支，检出它的合并目录回到 detached。
 * group：一起合入的子仓库。确认全部仓库（含主仓库）都能前进之后，先前进它们，最后才是主工作分支。
 */
export async function landReviewedCommit(repo: string, mainBranch: string, commit: string, deps: LandingDeps, group?: LandingGroup): Promise<LandingResult> {
  let sha: string
  try {
    sha = await out(deps, repo, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])
  } catch {
    return { kind: 'invalid', message: `提交 ${commit} 不存在（应传合并临时分支验证通过后的 HEAD，git rev-parse HEAD）` }
  }
  const commonDir = await out(deps, repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (await deps.exists(join(commonDir, RELEASE_LOCK))) return { kind: 'blocked', block: 'release_lock', detail: '发布脚本正在同步主工作分支（flagship-release.lock）' }
  const lock = join(commonDir, ARTIFACT_LOCK)
  if (!(await tryAcquire(lock, deps.now(), LAND_LOCK_MARK))) {
    const detail = (await heldBySetup(lock)) ? '主工作目录正在执行 worktree 初始化' : 'app 正在主工作目录写入文档'
    return { kind: 'blocked', block: 'artifact_lock', detail: `${detail}（flagship-artifact.lock）` }
  }
  let landed: string
  try {
    // 先取 artifact 锁再复查发布锁：与 release.sh「先写发布锁再等 artifact 锁」配对，不会互相卡死
    if (await deps.exists(join(commonDir, RELEASE_LOCK))) return { kind: 'blocked', block: 'release_lock', detail: '发布脚本正在同步主工作分支（flagship-release.lock）' }
    const main = await out(deps, repo, ['rev-parse', '--verify', `refs/heads/${mainBranch}`])
    if (main === sha) {
      const stopped = (await group?.check()) ?? (await group?.move())
      if (stopped) return stopped
    } else {
      if (!(await ok(deps, repo, ['merge-base', '--is-ancestor', main, sha]))) {
        const base = await out(deps, repo, ['merge-base', main, sha]).catch(() => '')
        const files = base ? (await out(deps, repo, ['diff', '--name-only', base, main])).split('\n').filter((f) => f !== '') : []
        return { kind: 'stale', main, files }
      }
      const dir = (await worktreeBranches(deps, repo)).find((w) => w.branch === mainBranch)?.dir
      if (group) {
        const why = dir === undefined ? undefined : await checkoutBlock(deps, dir, main, sha)
        const stopped = why !== undefined ? { kind: 'blocked' as const, block: 'dirty' as const, detail: `主工作目录 ${why}` } : ((await group.check()) ?? (await group.move()))
        if (stopped) return stopped
      }
      if (dir) {
        const mergeHead = await out(deps, dir, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'])
        if (await deps.exists(mergeHead)) return { kind: 'blocked', block: 'dirty', detail: '主工作目录正在合并（MERGE_HEAD）' }
        const r = await deps.git(dir, ['merge', '--ff-only', sha])
        if (r.code !== 0) return { kind: 'blocked', block: 'dirty', detail: `主工作目录 git merge --ff-only 失败：${(r.stderr.trim() || r.stdout.trim()).split('\n').slice(0, 8).join('\n')}` }
      } else {
        // 主工作分支没有检出在任何目录：带旧值保护直接移动引用
        await out(deps, repo, ['update-ref', `refs/heads/${mainBranch}`, sha, main])
      }
    }
    landed = await out(deps, repo, ['rev-parse', '--verify', `refs/heads/${mainBranch}`])
    if (landed !== sha) return { kind: 'blocked', block: 'dirty', detail: `快进后主工作分支是 ${landed.slice(0, 7)}，不是 ${sha.slice(0, 7)}` }
  } catch (e) {
    return { kind: 'blocked', block: 'dirty', detail: e instanceof Error ? e.message : String(e) }
  } finally {
    await unlink(lock).catch(() => undefined)
  }
  const removed = await cleanupReviewBranches(repo, mainBranch, deps, { mergedOnly: true }).catch(() => [])
  return { kind: 'landed', commit: landed, removed }
}

/**
 * 清理合并临时分支 `review/*`（TK-514 兜底）：
 * - 已合入主工作分支的：删除；
 * - 未合入、且 `taskStatus` 给出的任务状态不是 review 的（任务已合并 / 打回 / 取消、或查不到）：也删除；
 * mergedOnly 时只做第一种。检出它的 worktree 工作区不干净时跳过（下次再清）。返回删掉的分支。
 */
export async function cleanupReviewBranches(
  repo: string,
  mainBranch: string,
  deps: LandingDeps,
  opts: { mergedOnly?: boolean; taskStatus?: (taskId: string) => Promise<string | undefined> } = {}
): Promise<string[]> {
  const refs = (await out(deps, repo, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${REVIEW_BRANCH_PREFIX}`])).split('\n').filter((b) => b !== '')
  if (refs.length === 0) return []
  const main = await out(deps, repo, ['rev-parse', '--verify', `refs/heads/${mainBranch}`])
  const checkedOut = new Map((await worktreeBranches(deps, repo)).filter((w) => w.branch).map((w) => [w.branch as string, w.dir]))
  const removed: string[] = []
  for (const branch of refs) {
    const merged = await ok(deps, repo, ['merge-base', '--is-ancestor', branch, main])
    let drop = merged
    if (!drop && !opts.mergedOnly && opts.taskStatus) {
      const task = taskOfReviewBranch(branch)
      drop = task === undefined || (await opts.taskStatus(task)) !== 'review'
    }
    if (drop && (await dropReviewBranch(deps, repo, branch, main, checkedOut.get(branch)))) removed.push(branch)
  }
  return removed
}
