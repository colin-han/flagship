import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { recordExec } from '../execStats'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { baseMissingMessage, branchMissingMessage, HEAD_BASE, noCommitsMessage, notRepoMessage, suggestBaseBranch, type BaseBranchOptions } from '../../shared/projectPreflight'
import { integrationDirOf, parseWorktreeList } from './integrationDir'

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
  for (const w of parseWorktreeList(out)) entries.push({ dir: await realpathOr(w.dir), ...(w.branch ? { branch: w.branch } : {}) })
  return entries
}

/** `branch` 检出在哪个目录（真实路径）；没有检出返回 undefined。「检出主工作分支的目录」请用 integrationDir.ts 的集成目录解析。 */
export async function branchCheckedOutAt(repoPath: string, branch: string): Promise<string | undefined> {
  const entries = await listWorktrees(repoPath)
  return entries.find((e) => e.branch === branch)?.dir
}

/**
 * 确保 `dir` 是仓库 `repoPath` 的 worktree：不存在则按 `branch`（必要时从 `createFrom` 新建）创建。
 * 已存在时：`requireBranch`（默认 true）要求其检出的正是 `branch`；为 false 时只要求是本仓库的
 * worktree（任意分支）——agent 会在自己的 worktree 里切到任务分支，重启/对账不能因此失败。
 * 并发安全（TK-65）：多个调用方（补全 / 创建项目 / 会话启动）可能同时确保同一目录，创建撞车时
 * 重验一次，对方已建好且满足要求则按复用成功返回。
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
  // 并发的 worktree add 有两类瞬时冲突（TK-65）：git 的 index.lock（谁先写入谁持锁）与
  // 「路径已存在 / 分支已被其他 worktree 占用」（对方正把本目录建成 worktree）。短暂等待后重试 + 重验：
  // 对方建完且满足要求就按复用成功；分支被检出在**别的**目录是与并发无关的永久冲突，立即失败。
  let last: unknown
  for (let attempt = 0; attempt <= WORKTREE_ADD_RETRIES; attempt++) {
    try {
      await git(repoPath, args)
      return 'created'
    } catch (e) {
      last = e
      if (await worktreeSatisfies(repoPath, dir, branch, requireBranch)) return 'reused'
      const at = await branchCheckedOutAt(repoPath, branch).catch(() => undefined)
      if (at !== undefined && !(await sameDir(at, dir))) break // 永久冲突
      if (attempt < WORKTREE_ADD_RETRIES) await new Promise<void>((r) => setTimeout(r, WORKTREE_ADD_RETRY_MS))
    }
  }
  throw new GitSetupError(`创建 worktree ${dir}（分支 ${branch}）失败：${errText(last)}`)
}

/** dir 现在是否已是仓库 repoPath 的 worktree 且满足 branch / requireBranch 要求（ensureWorktree 竞态重验用）。 */
async function worktreeSatisfies(repoPath: string, dir: string, branch: string, requireBranch: boolean): Promise<boolean> {
  try {
    await fs.stat(dir)
    const real = await realpathOr(dir)
    const entry = (await listWorktrees(repoPath)).find((w) => w.dir === real)
    return entry !== undefined && (!requireBranch || entry.branch === branch)
  } catch {
    return false
  }
}

/** 并发 worktree add 的瞬时冲突（锁 / 路径已被对方建好 / 分支被对方检出）重试次数与间隔（TK-65）。 */
const WORKTREE_ADD_RETRIES = 15
const WORKTREE_ADD_RETRY_MS = 100

/** 两个目录是否同一个（各自能解析真实路径就解析，解析不了按原样比较）。 */
async function sameDir(a: string, b: string): Promise<boolean> {
  return (await realpathOr(a)) === (await realpathOr(b))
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
      // 集成目录（检出主工作分支的目录，本机看板 TK-47）：与文件树 / 预览 / 讨论入库用的是同一个解析，保证会话和它们看的是同一个目录
      const dir = await integrationDirOf(cfg, (cwd, args) => git(cwd, [...args]))
      return { dir, branch: cfg.mainBranch }
    }
  }
}
