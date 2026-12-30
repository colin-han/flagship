import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitResult } from '../artifacts/artifactGit'
import { worktreeBranches } from '../git/reviewLanding'

/**
 * 把最新的主工作分支合进直改分支，以及撤销这次合并（docs/requirements/quick-change.md §6）。
 *
 * 在检出直改分支的目录（Architect 的 worktree）里进行，那里可能有别人的内容，所以：
 * - 合并前目录必须完全干净；
 * - 撤销只针对 app 自己做的合并：核对分支位置、合并的两个父提交，对不上就不动；
 * - 撤销用 `merge --abort` 和 `reset --keep`，会覆盖没提交内容时 git 自己拒绝，不用 `reset --hard`。
 */

export type Git = (cwd: string, args: readonly string[]) => Promise<GitResult>

/** 合并前存盘：app 中途退出后，凭它认出并撤销自己做的合并。 */
export interface SyncRecord {
  /** 合并前直改分支的提交 */
  before: string
  /** 合进来的主工作分支提交 */
  main: string
  message: string
  /** 合并提交；还没提交时缺省 */
  commit?: string
}

export type MergeOutcome = { kind: 'merged'; commit: string } | { kind: 'conflict'; files: string[] } | { kind: 'failed'; why: string; detail: string }

/** 没提交的合并里，文件比 MERGE_HEAD 晚这么久以上，就是合并之后有人改过。 */
const TOUCH_SLACK_MS = 2000

const outputOf = (r: GitResult): string => [r.stdout.trim(), r.stderr.trim()].filter((s) => s !== '').join('\n')
const nul = (s: string): string[] => s.split('\0').filter((x) => x !== '')

async function must(git: Git, dir: string, args: readonly string[]): Promise<string> {
  const r = await git(dir, args)
  if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${outputOf(r)}`)
  return r.stdout
}

const gitPath = async (git: Git, dir: string, name: string): Promise<string> => (await must(git, dir, ['rev-parse', '--path-format=absolute', '--git-path', name])).trim()

/** 进行中的合并要合进来的提交；没有进行中的合并返回 undefined。 */
export async function mergeHeadOf(git: Git, dir: string): Promise<string | undefined> {
  try {
    return (await readFile(await gitPath(git, dir, 'MERGE_HEAD'), 'utf8')).trim()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

const parentsOf = async (git: Git, dir: string, commit: string): Promise<string> => (await git(dir, ['rev-parse', `${commit}^1`, `${commit}^2`])).stdout.trim()

/** 在 dir 里合并并提交（提交钩子照常执行）。调用前要确认目录干净、停在 rec.before 上；没有成功时由调用方用 undoMerge 恢复。 */
export async function mergeLatest(git: Git, dir: string, rec: SyncRecord): Promise<MergeOutcome> {
  const m = await git(dir, ['merge', '--no-ff', '--no-commit', '-m', rec.message, rec.main])
  if (m.code !== 0) {
    const files = nul((await git(dir, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout)
    return files.length > 0 ? { kind: 'conflict', files } : { kind: 'failed', why: 'git merge 失败', detail: outputOf(m) }
  }
  // 分两步：直接 git merge 提交时不经过 pre-commit 钩子
  const c = await git(dir, ['commit', '--no-edit', '-q'])
  if (c.code !== 0) return { kind: 'failed', why: '合并提交没有成功（可能被提交钩子拦下）', detail: outputOf(c) }
  const commit = (await must(git, dir, ['rev-parse', 'HEAD'])).trim()
  if ((await parentsOf(git, dir, commit)) !== `${rec.before}\n${rec.main}`) return { kind: 'failed', why: '合并期间分支又有了新的提交', detail: '' }
  return { kind: 'merged', commit }
}

/** 合并停下之后，有没有人在这个目录里改过文件。 */
async function touchedSince(git: Git, dir: string): Promise<boolean> {
  if ((await must(git, dir, ['diff', '--name-only', '--diff-filter=D', '-z'])) !== '') return true
  const at = (await lstat(await gitPath(git, dir, 'MERGE_HEAD'))).mtimeMs
  for (const f of nul(await must(git, dir, ['diff', '--name-only', '-z', 'HEAD']))) {
    const st = await lstat(join(dir, f)).catch(() => undefined)
    if (st && st.mtimeMs > at + TOUCH_SLACK_MS) return true
  }
  return false
}

/**
 * 撤销 rec 这次合并，回到合并前的提交；没有要撤销的什么都不做。
 * recovering：app 重启后才来撤销，中间可能有人动过，没提交的合并要多核对一步。
 * 返回没能撤销的原因；撤销好了（或不需要）返回 undefined。
 */
export async function undoMerge(git: Git, repo: string, branch: string, rec: SyncRecord, recovering: boolean): Promise<string | undefined> {
  const head = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
  if (head.code !== 0) return undefined
  const tip = head.stdout.trim()
  const dir = (await worktreeBranches({ git, exists: async () => false, now: Date.now }, repo)).find((w) => w.branch === branch)?.dir
  if (tip === rec.before) {
    if (dir === undefined || (await mergeHeadOf(git, dir)) !== rec.main) return undefined
    if (recovering && (await touchedSince(git, dir))) return `${dir} 里有一次没完成的合并，之后又有文件被改动`
    const r = await git(dir, ['merge', '--abort'])
    return r.code === 0 ? undefined : `${dir} 里没完成的合并撤销失败：${outputOf(r)}`
  }
  const mine = rec.commit !== undefined ? tip === rec.commit : (await parentsOf(git, repo, tip)) === `${rec.before}\n${rec.main}` && (await must(git, repo, ['log', '-1', '--format=%s', tip])).trim() === rec.message
  if (!mine) return `分支 ${branch} 又有了新的提交`
  if (dir === undefined) return `分支 ${branch} 已经不在任何目录里检出，合并提交还在上面`
  if ((await must(git, dir, ['status', '--porcelain', '--untracked-files=no'])).trim() !== '') return `${dir} 有没提交的改动，合并提交还在分支 ${branch} 上`
  const r = await git(dir, ['reset', '--keep', '--quiet', rec.before])
  return r.code === 0 ? undefined : `合并提交还在分支 ${branch} 上，撤销失败：${outputOf(r)}`
}
