import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitResult } from '../artifacts/artifactGit'
import type { ProjectConfig } from '../../shared/types'

/**
 * 主工作目录（TK-47）：**检出主工作分支的目录**。全 app 只有这一处定义，需要「按主工作分支读写文件」的功能都经由它拿目录：
 * 会话的 `integration` 工作目录（resolveSessionCwd）、主工作目录脏检查（IntegrationDirtyOps）、巡检用的 `ctx.integrationDir`（reviewHousekeeping）、
 * 文件树 / 文件预览 / 文件引用（SessionIoService）、讨论入库（RepoDocService）。
 *
 * 规则：主工作分支已经检出在某个 worktree 里 → 那个目录；没有 → `<worktreeRoot>/integration`（项目刚建、worktree 还没创建时是它应该在的位置）。
 * 每次调用都重新解析（一个 `git worktree list`），不做缓存：主工作分支被检出到别的 worktree 后，下一次调用就跟过去。
 */

export type IntegrationCfg = Pick<ProjectConfig, 'repoPath' | 'mainBranch'> & Partial<Pick<ProjectConfig, 'worktreeRoot'>>

/** 执行 git 并返回标准输出；失败抛错。 */
export type GitStdoutRunner = (cwd: string, args: readonly string[]) => Promise<string>

export interface IntegrationLocation {
  dir: string
  branch: string
  /** 主工作分支现在是不是真的检出在 dir（false = 还没有检出，dir 是它应该在的位置） */
  checkedOut: boolean
  /** 目录现在存不存在（不存在 = 主工作目录尚未创建） */
  exists: boolean
}

/** `git worktree list --porcelain` 的输出 → 每个 worktree 的目录与检出的分支（detached 时没有 branch）。 */
export function parseWorktreeList(text: string): Array<{ dir: string; branch?: string }> {
  const list: Array<{ dir: string; branch?: string }> = []
  for (const block of text.split(/\r?\n\s*\r?\n/)) {
    const dir = /^worktree (.+)$/m.exec(block)?.[1]
    if (!dir) continue
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]
    list.push({ dir, ...(branch ? { branch } : {}) })
  }
  return list
}

/** 主工作分支没有检出时，主工作目录应该在的位置：`<worktreeRoot>/integration`；没有 worktreeRoot 的调用方退回仓库目录。 */
export function defaultIntegrationDir(cfg: IntegrationCfg): string {
  return cfg.worktreeRoot ? join(cfg.worktreeRoot, 'integration') : cfg.repoPath
}

/** 纯规则：worktree 列表 → 主工作目录（主工作分支所在的 worktree；没有就用默认位置）。 */
export function integrationDirFrom(worktrees: readonly { dir: string; branch?: string }[], cfg: IntegrationCfg): string {
  return worktrees.find((w) => w.branch === cfg.mainBranch)?.dir ?? defaultIntegrationDir(cfg)
}

const realOrSelf = async (p: string): Promise<string> => realpath(p).catch(() => p)

/** 目录现在存不存在。 */
export const dirExists = (dir: string): Promise<boolean> => stat(dir).then((s) => s.isDirectory(), () => false)

/**
 * 解析主工作目录的位置与存在性。run 缺省是项目自己的 git 执行方式；git 失败（不是仓库等）时按「主工作分支没有检出」处理，用默认位置。
 * 路径取真实路径（与 worktree 列表、会话工作目录的口径一致：macOS 上 `/var` 与 `/private/var` 是同一个目录）。
 */
export async function integrationLocationOf(cfg: IntegrationCfg, run: GitStdoutRunner): Promise<IntegrationLocation> {
  let worktrees: Array<{ dir: string; branch?: string }> = []
  try {
    worktrees = parseWorktreeList(await run(cfg.repoPath, ['worktree', 'list', '--porcelain']))
  } catch {
    // 读不到 worktree 列表：按主工作分支没有检出处理
  }
  const found = worktrees.find((w) => w.branch === cfg.mainBranch)
  const dir = found ? await realOrSelf(found.dir) : defaultIntegrationDir(cfg)
  return { dir, branch: cfg.mainBranch, checkedOut: found !== undefined, exists: await dirExists(dir) }
}

/** 只要目录（不关心存不存在）：会话工作目录用它（目录不存在时由调用方创建 worktree）。 */
export async function integrationDirOf(cfg: IntegrationCfg, run: GitStdoutRunner): Promise<string> {
  return (await integrationLocationOf(cfg, run)).dir
}

/** 「不抛错、返回退出码」的 git 执行器（artifactGit 的 ArtifactGitDeps.git、integrationDirty 的 GitFn 都是这一种）。 */
export type GitResultFn = (cwd: string, args: readonly string[]) => Promise<GitResult>

/** 把「不抛错、返回退出码」的 git 执行器包成这里用的执行器（失败抛错）。 */
export const gitFnRunner =
  (git: GitResultFn): GitStdoutRunner =>
  async (cwd, args) => {
    const r = await git(cwd, args)
    if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim())
    return r.stdout
  }
