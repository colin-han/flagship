import type { Task } from '../../shared/types'
import { assertRefName, realDeps, type GitDeps } from '../git/gitStatus'
import type { BoardStore } from '../store/boardStore'

/** 自动迁移时记录的操作者。 */
export const RELEASE_ACTOR = 'flagship-app'

/** 分支（或引用）当前指向的提交；失败返回 undefined。 */
export async function commitOf(repo: string, ref: string, deps: GitDeps = realDeps): Promise<string | undefined> {
  try {
    assertRefName(ref)
    return (await deps.run(repo, ['rev-parse', '--verify', `${ref}^{commit}`])).trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * 存量 merged 任务（没有 mergeCommit）回填：
 * 1. 主工作分支上 `Merge branch '<分支>'` 的合并提交；
 * 2. 分支引用仍存在时取分支顶端提交；
 * 3. 都没有：unknown（留在待发布组，可手动标为已完成）。
 */
export async function backfillMergeCommit(repo: string, mainBranch: string, task: Pick<Task, 'branch'>, deps: GitDeps = realDeps): Promise<{ mergeCommit?: string; unknown?: boolean }> {
  const branch = task.branch?.trim()
  if (!branch) return { unknown: true }
  try {
    assertRefName(mainBranch)
    const out = (await deps.run(repo, ['log', mainBranch, '--merges', '-n1', '--format=%H', '-F', `--grep=Merge branch '${branch}'`, '--'])).trim()
    if (out) return { mergeCommit: out.split('\n')[0] }
  } catch {
    // 继续回退到分支顶端
  }
  const tip = await commitOf(repo, `refs/heads/${branch}`, deps)
  return tip ? { mergeCommit: tip } : { unknown: true }
}

/** commit 是否已在发布分支中（rev-list 计数为 0）；引用不存在等错误返回 undefined（本轮跳过）。 */
export async function isInRelease(repo: string, commit: string, releaseBranch: string, deps: GitDeps = realDeps): Promise<boolean | undefined> {
  try {
    assertRefName(releaseBranch)
    const n = Number((await deps.run(repo, ['rev-list', '--count', `${releaseBranch}..${commit}`, '--'])).trim())
    return Number.isFinite(n) ? n === 0 : undefined
  } catch {
    return undefined
  }
}

export interface ReleaseCheckInput {
  repo: string
  mainBranch: string
  releaseBranch: string
  tasks: readonly Task[]
  board: Pick<BoardStore, 'recordMergeInfo' | 'markReleased'>
  deps?: GitDeps
  /** 上几轮查过、当时还不在发布分支里的提交（`仓库\0提交` → 当时发布分支的提交号）；调用方持有，跨轮复用 */
  memo?: Map<string, string>
}

/**
 * 发布判定：对 merged 任务（缺 mergeCommit 的先回填），commit 已进入发布分支的批量改为 released，并写一条合并事件。
 * 返回迁移的任务号。没有 merged 任务时不跑任何 git 命令。
 */
export async function checkReleases(input: ReleaseCheckInput): Promise<string[]> {
  const deps = input.deps ?? realDeps
  const status = new Map(input.tasks.map((t) => [t.id, t.status]))
  // 主任务还没合回（或被取消）的子任务只在主任务分支上，不参与发布判定
  const landed = (t: Task): boolean => t.parentId === undefined || status.get(t.parentId) === 'merged' || status.get(t.parentId) === 'released'
  const merged = input.tasks.filter((t) => t.status === 'merged' && landed(t))
  if (merged.length === 0) return []
  const ready: string[] = []
  // 有 memo 时每轮只解析一次发布分支（总是最新的）；「提交是否在某个发布提交里」不会变，发布分支没动就不用再查
  const releaseSha = input.memo ? await commitOf(input.repo, input.releaseBranch, deps) : undefined
  if (input.memo && releaseSha === undefined) return []
  for (const t of merged) {
    let commit = t.mergeCommit
    if (!commit && !t.mergeUnknown) {
      const r = await backfillMergeCommit(input.repo, input.mainBranch, t, deps)
      await input.board.recordMergeInfo(t.id, r)
      commit = r.mergeCommit
    }
    if (!commit) continue
    const key = `${input.repo}\0${commit}`
    if (releaseSha !== undefined && input.memo?.get(key) === releaseSha) continue
    const included = await isInRelease(input.repo, commit, releaseSha ?? input.releaseBranch, deps)
    if (included === true) {
      ready.push(t.id)
      input.memo?.delete(key)
    } else if (included === false && releaseSha !== undefined) input.memo?.set(key, releaseSha)
  }
  if (ready.length === 0) return []
  const sha = (releaseSha ?? (await commitOf(input.repo, input.releaseBranch, deps)) ?? '').slice(0, 7) || input.releaseBranch
  return input.board.markReleased(ready, RELEASE_ACTOR, input.releaseBranch, sha)
}
