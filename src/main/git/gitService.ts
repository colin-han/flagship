import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { recordExec } from '../execStats'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { baseMissingMessage, branchMissingMessage, HEAD_BASE, noCommitsMessage, notRepoMessage, suggestBaseBranch, type BaseBranchOptions } from '../../shared/projectPreflight'

const execFileAsync = promisify(execFile)

export type GitSetupErrorCode = 'BRANCH_MISSING' | 'NOT_A_REPO' | 'BASE_MISSING' | 'NO_COMMITS'

export class GitSetupError extends Error {
  readonly code?: GitSetupErrorCode
  readonly branch?: string
  /** BRANCH_MISSING 时的基线候选（TK-519） */
  readonly bases?: BaseBranchOptions
  constructor(message: string, extra: { code?: GitSetupErrorCode; branch?: string; bases?: BaseBranchOptions } = {}) {
    super(message)
    this.name = 'GitSetupError'
    this.code = extra.code
    this.branch = extra.branch
    this.bases = extra.bases
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  recordExec(`git:${args[0] ?? ''}`)
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout
}

function errText(e: unknown): string {
  if (e && typeof e === 'object' && 'stderr' in e && typeof e.stderr === 'string' && e.stderr.trim()) {
    return e.stderr.trim()
  }
  return e instanceof Error ? e.message : String(e)
}

async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  try {
    await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

/** 本地分支列表与建议基线（TK-519 / 用户 #22191）：develop → main → master → 当前分支。 */
export async function baseBranchOptions(repoPath: string): Promise<BaseBranchOptions> {
  const out = await git(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).catch(() => '')
  const branches = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const current = (await git(repoPath, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim() || undefined
  const suggested = suggestBaseBranch({ branches, current })
  return { branches, ...(suggested !== undefined ? { suggested } : {}) }
}

export async function assertRepoAndBranch(repoPath: string, branch: string): Promise<void> {
  try {
    await git(repoPath, ['rev-parse', '--git-dir'])
  } catch {
    throw new GitSetupError(notRepoMessage(repoPath), { code: 'NOT_A_REPO', branch })
  }
  try {
    await git(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  } catch {
    throw new GitSetupError(noCommitsMessage(repoPath), { code: 'NO_COMMITS', branch })
  }
  if (!(await branchExists(repoPath, branch))) {
    throw new GitSetupError(branchMissingMessage(repoPath, branch), { code: 'BRANCH_MISSING', branch, bases: await baseBranchOptions(repoPath) })
  }
}

/** 从 `from` 创建分支 `branch`：只建分支，不检出、不改工作目录。 */
export async function createBranch(repoPath: string, branch: string, from: string): Promise<void> {
  // HEAD = 从当前 HEAD 提交创建（仓库没有本地分支、游离 HEAD 时的选择，TK-519）；其余必须是已有的本地分支
  const baseOk = from === HEAD_BASE ? await git(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(() => true, () => false) : await branchExists(repoPath, from)
  if (!baseOk) {
    throw new GitSetupError(baseMissingMessage(branch, from, (await baseBranchOptions(repoPath)).branches), { code: 'BASE_MISSING', branch: from })
  }
  try {
    await git(repoPath, ['branch', '--', branch, from])
  } catch (e) {
    throw new GitSetupError(`从 ${from} 创建分支 ${branch} 失败：${errText(e)}`)
  }
}

interface WorktreeEntry {
  dir: string
  branch?: string
}

async function listWorktrees(repoPath: string): Promise<WorktreeEntry[]> {
  const out = await git(repoPath, ['worktree', 'list', '--porcelain'])
  const entries: WorktreeEntry[] = []
  for (const block of out.split(/\r?\n\r?\n/)) {
    let dir: string | undefined
    let branch: string | undefined
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) dir = line.slice('worktree '.length)
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length)
    }
    if (dir) entries.push({ dir: await realpathOr(dir), branch })
  }
  return entries
}

export async function branchCheckedOutAt(repoPath: string, branch: string): Promise<string | undefined> {
  const entries = await listWorktrees(repoPath)
  return entries.find((e) => e.branch === branch)?.dir
}

/**
 * 确保 `dir` 是仓库 `repoPath` 的 worktree：不存在则按 `branch`（必要时从 `createFrom` 新建）创建。
 * 已存在时：`requireBranch`（默认 true）要求其检出的正是 `branch`；为 false 时只要求是本仓库的
 * worktree（任意分支）——agent 会在自己的 worktree 里切到任务分支，重启/对账不能因此失败。
 */
export async function ensureWorktree(
  repoPath: string,
  dir: string,
  opts: { branch: string; createFrom?: string; requireBranch?: boolean }
): Promise<'created' | 'reused'> {
  const { branch, createFrom, requireBranch = true } = opts
  let exists = true
  try {
    await fs.stat(dir)
  } catch {
    exists = false
  }

  if (exists) {
    const real = await realpathOr(dir)
    const entry = (await listWorktrees(repoPath)).find((e) => e.dir === real)
    if (!entry) throw new GitSetupError(`目录 ${dir} 已存在，但不是仓库 ${repoPath} 的 worktree`)
    if (requireBranch && entry.branch !== branch) {
      throw new GitSetupError(`目录 ${dir} 检出的是分支 ${entry.branch ?? '(detached)'}，期望 ${branch}`)
    }
    return 'reused'
  }

  const branchAlready = await branchExists(repoPath, branch)
  let args: string[]
  if (branchAlready) {
    args = ['worktree', 'add', dir, branch]
  } else if (createFrom) {
    args = ['worktree', 'add', '-b', branch, dir, createFrom]
  } else {
    throw new GitSetupError(`分支 ${branch} 不存在，且未指定基线分支，无法创建 worktree ${dir}`)
  }
  try {
    await git(repoPath, args)
  } catch (e) {
    throw new GitSetupError(`创建 worktree ${dir}（分支 ${branch}）失败：${errText(e)}`)
  }
  return 'created'
}

/** `opts.worktreeBranch`：worktree 类会话的分支名（由 AppPaths.worktreeBranch 提供，区分 dev/prod）；默认 `<slug>/<role>`。 */
export async function resolveSessionCwd(
  cfg: ProjectConfig,
  s: SessionConfig,
  opts: { worktreeBranch?: (role: string) => string } = {}
): Promise<{ dir: string; branch?: string; createFrom?: string }> {
  switch (s.cwd) {
    case 'repo':
      return { dir: cfg.repoPath }
    case 'worktree':
      return {
        dir: path.join(cfg.worktreeRoot, s.role),
        branch: opts.worktreeBranch ? opts.worktreeBranch(s.role) : `${cfg.slug}/${s.role}`,
        createFrom: cfg.mainBranch
      }
    case 'integration': {
      const existing = await branchCheckedOutAt(cfg.repoPath, cfg.mainBranch)
      if (existing) return { dir: existing, branch: cfg.mainBranch }
      return { dir: path.join(cfg.worktreeRoot, 'integration'), branch: cfg.mainBranch }
    }
  }
}
