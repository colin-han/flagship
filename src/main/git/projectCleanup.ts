import { execBounded, gitTimeout } from '../proc/boundedExec'
import { unmountProjectSubRepos } from './subRepoMounts'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isMonitor } from '../../shared/roles'
import { ownedMergeDir } from '../review/mergeDir'
import { ownedTestDirs } from '../fullTest/fullTestDir'
import { ownedParentDirs } from '../review/parentDirs'
import { recordExec } from '../execStats'
import type { ProjectConfig } from '../../shared/types'
import type { ProjectDeleteItem, ProjectDeleteReport } from '../../shared/projectRemoval'
import { nestedRiskTitle, unconfirmedRisks, type NestedRisk } from '../../shared/nestedRisk'
import type { GitDeps } from './gitStatus'
import { scanNestedRisks } from './nestedRisk'

/**
 * 删除项目（TK-209 / E1）的清理动作：只删确认过的内容。
 * - 数据目录：只允许 `<dataDir>/projects/<slug>/`，且不得与主仓库 / worktree 根目录重叠；
 * - worktree：只删本项目会话的 worktree（必须是该仓库已登记的非主 worktree），不干净的跳过、绝不强删；
 * - 分支：只删已合入主工作分支的 `task/*`，主分支 / 发布分支 / 被检出的分支一律跳过。
 * 主仓库目录本身与 develop / main 等主分支绝不触碰。
 */

async function git(cwd: string, args: string[]): Promise<string> {
  recordExec(`git:${args[0] ?? ''}`)
  const { stdout } = await execBounded('git', args, { cwd, timeout: gitTimeout(args) })
  return stdout
}

function errText(e: unknown): string {
  if (e && typeof e === 'object' && 'stderr' in e && typeof e.stderr === 'string' && e.stderr.trim()) return e.stderr.trim()
  return e instanceof Error ? e.message : String(e)
}

async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

/** a 是否等于 b 或位于 b 之内（均为绝对路径）。 */
function within(a: string, b: string): boolean {
  const rel = path.relative(b, a)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 永远不删除的分支名（另加项目的主工作分支与发布分支）。 */
const PROTECTED_BRANCHES = ['main', 'master', 'develop']

/**
 * 校验并返回可删除的项目数据目录：必须恰好是 `<dataDir>/projects/<slug>`，
 * 且与主仓库、worktree 根目录互不包含（防止配置异常时误删代码）。不合法时抛错。
 */
export async function deletableDataDir(dataDir: string, slug: string, cfg: Pick<ProjectConfig, 'repoPath' | 'worktreeRoot'>): Promise<string> {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(slug)) throw new Error(`项目标识 "${slug}" 不合法，拒绝删除`)
  const root = await realpathOr(path.join(dataDir, 'projects'))
  const dir = path.join(root, slug)
  const real = await realpathOr(dir)
  if (real !== dir || path.dirname(real) !== root) throw new Error(`项目数据目录 ${dir} 不在 ${root} 下（可能是符号链接），拒绝删除`)
  for (const [label, p] of [
    ['主仓库', cfg.repoPath],
    ['worktree 根目录', cfg.worktreeRoot]
  ] as const) {
    if (!p) continue
    const other = await realpathOr(p)
    if (within(other, real) || within(real, other)) throw new Error(`项目数据目录 ${real} 与${label} ${other} 重叠，拒绝删除`)
  }
  return real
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

/** app 建的合并目录、测试目录和父任务目录；projectDir 是项目数据目录。 */
export const ownedDirs = (projectDir: string, cfg: Pick<ProjectConfig, 'worktreeRoot' | 'sessions'>): string[] => [ownedMergeDir(projectDir, cfg), ...ownedTestDirs(projectDir, cfg).map((x) => x.dir), ...ownedParentDirs(projectDir, cfg).map((x) => x.dir)].filter((d) => d !== undefined)

/**
 * 本项目会话的 worktree 候选目录：worktree 类会话为 `<worktreeRoot>/<role>`，另加 `<worktreeRoot>/integration`
 * （app 建的主工作目录：旧项目的 reviewer 是 integration 类；TK-514 起 reviewer 迁到自己的 worktree，主工作目录仍可能留着）。
 * own：app 建的合并目录、测试目录和父任务目录（ownedDirs）。不存在的目录删除时会跳过。
 */
export function projectWorktreeDirs(cfg: Pick<ProjectConfig, 'worktreeRoot' | 'sessions'>, own: readonly string[] = []): string[] {
  const dirs = new Set<string>()
  for (const s of cfg.sessions) if (s.cwd === 'worktree' || isMonitor(s)) dirs.add(path.join(cfg.worktreeRoot, s.role))
  dirs.add(path.join(cfg.worktreeRoot, 'integration'))
  for (const d of own) dirs.add(d)
  return [...dirs]
}

export interface NestedOpts {
  /** 用户确认「不要了」的子仓库风险标识 */
  discard?: readonly string[]
  deps?: GitDeps
}

/** 删除项目时会连子仓库内容一起丢的项（预检用）。主仓库的 worktree 列表读不到时没有可删的目录 */
export async function cleanupRisks(cfg: ProjectConfig, projectDir: string, deps?: GitDeps): Promise<NestedRisk[]> {
  const entries = await listWorktrees(cfg.repoPath).catch(() => [])
  const registered = new Set(entries.slice(1).map((e) => e.dir))
  const dirs: string[] = []
  for (const d of projectWorktreeDirs(cfg, ownedDirs(projectDir, cfg))) if (registered.has(await realpathOr(d))) dirs.push(d)
  return scanNestedRisks(cfg.repoPath, dirs, deps ? { deps } : {})
}

/**
 * 删除给定的 worktree（`git worktree remove`，不加 --force）：
 * 目录不存在 / 不是该仓库的 worktree / 是主 worktree / 不干净 都跳过并说明原因。
 */
export async function removeWorktrees(repoPath: string, dirs: readonly string[], opts: NestedOpts = {}): Promise<ProjectDeleteItem[]> {
  const out: ProjectDeleteItem[] = []
  const repoReal = await realpathOr(repoPath)
  let entries: WorktreeEntry[]
  try {
    entries = await listWorktrees(repoPath)
  } catch (e) {
    return dirs.map((d) => ({ kind: 'worktree', target: d, ok: false, reason: `读取 worktree 列表失败：${errText(e)}` }))
  }
  const mainDir = entries[0]?.dir
  for (const d of dirs) {
    const item = (ok: boolean, reason?: string): ProjectDeleteItem => ({ kind: 'worktree', target: d, ok, ...(reason ? { reason } : {}) })
    const exists = await fs.stat(d).then(
      () => true,
      () => false
    )
    if (!exists) {
      out.push(item(false, '目录不存在'))
      continue
    }
    const real = await realpathOr(d)
    if (real === repoReal || real === mainDir || within(repoReal, real)) {
      out.push(item(false, '是主仓库目录，绝不删除'))
      continue
    }
    if (!entries.some((e) => e.dir === real)) {
      out.push(item(false, '不是该仓库登记的 worktree'))
      continue
    }
    let dirty: string
    try {
      dirty = (await git(real, ['status', '--porcelain'])).trim()
    } catch (e) {
      out.push(item(false, `检查状态失败：${errText(e)}`))
      continue
    }
    if (dirty !== '') {
      const n = dirty.split(/\r?\n/).length
      out.push(item(false, `worktree 不干净（${n} 处未提交改动 / 未跟踪文件），未删除`))
      continue
    }
    // git 不会因为被忽略的子仓库拒绝删除（TK-665）
    const risks = unconfirmedRisks(await scanNestedRisks(repoPath, [d], { doomed: dirs, ...(opts.deps ? { deps: opts.deps } : {}) }), opts.discard)
    if (risks.length > 0) {
      out.push(item(false, `子仓库里有会丢的内容，未删除：${risks.map(nestedRiskTitle).join('、')}`))
      continue
    }
    try {
      await git(repoPath, ['worktree', 'remove', real])
      out.push(item(true))
    } catch (e) {
      out.push(item(false, `git worktree remove 失败：${errText(e)}`))
    }
  }
  return out
}

/**
 * 删除已合入主工作分支的 `task/*` 本地分支；未合入、被 worktree 检出、受保护的分支跳过并说明原因。
 * 合入判断：`git merge-base --is-ancestor <分支> <主工作分支>`。
 */
export async function removeMergedTaskBranches(repoPath: string, mainBranch: string, extraProtected: readonly string[] = []): Promise<ProjectDeleteItem[]> {
  const out: ProjectDeleteItem[] = []
  const protectedSet = new Set([...PROTECTED_BRANCHES, mainBranch, ...extraProtected])
  let branches: string[]
  let checkedOut: Set<string>
  try {
    branches = (await git(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/task/']))
      .split(/\r?\n/)
      .map((b) => b.trim())
      .filter((b) => b.startsWith('task/'))
    checkedOut = new Set((await listWorktrees(repoPath)).map((e) => e.branch).filter((b): b is string => b !== undefined))
  } catch (e) {
    return [{ kind: 'branch', target: 'task/*', ok: false, reason: `读取分支失败：${errText(e)}` }]
  }
  for (const b of branches) {
    const item = (ok: boolean, reason?: string): ProjectDeleteItem => ({ kind: 'branch', target: b, ok, ...(reason ? { reason } : {}) })
    if (protectedSet.has(b)) {
      out.push(item(false, '受保护的主分支'))
      continue
    }
    if (checkedOut.has(b)) {
      out.push(item(false, '正被某个 worktree 检出'))
      continue
    }
    let merged: boolean
    try {
      await git(repoPath, ['merge-base', '--is-ancestor', `refs/heads/${b}`, `refs/heads/${mainBranch}`])
      merged = true
    } catch {
      merged = false
    }
    if (!merged) {
      out.push(item(false, `未合入 ${mainBranch}`))
      continue
    }
    try {
      // 已确认合入主工作分支：用 -D 避免 git 以当前 HEAD 判断合入状态（HEAD 不一定是主工作分支）
      await git(repoPath, ['branch', '-D', b])
      out.push(item(true))
    } catch (e) {
      out.push(item(false, `删除失败：${errText(e)}`))
    }
  }
  return out
}

/** 删除项目数据目录（已经过 {@link deletableDataDir} 校验）。 */
export async function removeDataDir(dir: string): Promise<ProjectDeleteItem> {
  try {
    await fs.rm(dir, { recursive: true, force: true })
    return { kind: 'data', target: dir, ok: true }
  } catch (e) {
    return { kind: 'data', target: dir, ok: false, reason: errText(e) }
  }
}

/**
 * 删除项目的清理部分（调用方须已关闭项目、停止会话）：可选删除 worktree 与已合入的 task 分支，最后删除数据目录。
 * 数据目录校验不通过时什么都不删，直接抛错。
 */
export async function cleanupProject(
  dataDir: string,
  cfg: ProjectConfig,
  opts: { worktrees: boolean; branches: boolean; discard?: readonly string[] },
  deps?: GitDeps
): Promise<ProjectDeleteReport> {
  const dir = await deletableDataDir(dataDir, cfg.slug, cfg)
  const items: ProjectDeleteItem[] = []
  if (opts.worktrees) {
    const dirs = projectWorktreeDirs(cfg, ownedDirs(dir, cfg))
    items.push(...(await removeWorktrees(cfg.repoPath, dirs, { ...(opts.discard ? { discard: opts.discard } : {}), ...(deps ? { deps } : {}) })))
    // 先检查、删 worktree，之后才处理 app 挂的子仓库（TK-667）
    await unmountProjectSubRepos(dir, dirs)
  }
  if (opts.branches) items.push(...(await removeMergedTaskBranches(cfg.repoPath, cfg.mainBranch, cfg.releaseBranch ? [cfg.releaseBranch] : [])))
  items.push(await removeDataDir(dir))
  return { slug: cfg.slug, name: cfg.name, items }
}
