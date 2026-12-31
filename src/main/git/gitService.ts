import { execBounded, gitTimeout } from '../proc/boundedExec'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { recordExec } from '../execStats'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { baseMissingMessage, branchMissingMessage, HEAD_BASE, noCommitsMessage, notRepoMessage, suggestBaseBranch, type BaseBranchOptions } from '../../shared/projectPreflight'
import { integrationDirOf, parseWorktreeList } from './integrationDir'

export type GitSetupErrorCode = 'BRANCH_MISSING' | 'NOT_A_REPO' | 'BASE_MISSING' | 'NO_COMMITS' | 'REMOTE_UNREACHABLE' | 'REMOTE_CHOICE'

export class GitSetupError extends Error {
  readonly code?: GitSetupErrorCode
  readonly branch?: string
  /** BRANCH_MISSING 时的基线候选（TK-519） */
  readonly bases?: BaseBranchOptions
  /** REMOTE_CHOICE 时可选的远端 */
  readonly remotes?: string[]
  constructor(message: string, extra: { code?: GitSetupErrorCode; branch?: string; bases?: BaseBranchOptions; remotes?: string[] } = {}) {
    super(message)
    this.name = 'GitSetupError'
    this.code = extra.code
    this.branch = extra.branch
    this.bases = extra.bases
    this.remotes = extra.remotes
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  recordExec(`git:${args[0] ?? ''}`)
  const { stdout } = await execBounded('git', args, { cwd, timeout: gitTimeout(args) })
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

/** `branch` 检出在哪个目录（真实路径）；没有检出返回 undefined。「检出主工作分支的目录」请用 integrationDir.ts 的主工作目录解析。 */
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
 * 没建完的 worktree（本机看板 TK-66）：上一次 `git worktree add` 中途失败（并发的两个 add 互相覆盖 `.git` 指针文件后
 * 抢同一个 index.lock，可能两边都失败）会留下「目录在、但没登记」的残留，之后每次都报「已存在，但不是 worktree」。
 * 这种残留自动清掉重建；目录里只要有目标分支之外的文件就不动，照旧报错。
 * 反向残留（TK-72）：并发 add 的输家可能留下「已登记、目录缺失」的登记（git 之后每次 add 都报
 * missing but already registered），重试中确认同一状态持续后在自动清掉那条登记、重建目录。
 */
export async function ensureWorktree(
  repoPath: string,
  dir: string,
  opts: { branch: string; createFrom?: string; requireBranch?: boolean }
): Promise<'created' | 'reused'> {
  const { branch, createFrom, requireBranch = true } = opts
  const branchAlready = await branchExists(repoPath, branch)
  let exists = true
  try {
    await fs.stat(dir)
  } catch {
    exists = false
  }

  if (exists) {
    const real = await realpathOr(dir)
    const entry = (await listWorktrees(repoPath)).find((e) => e.dir === real)
    if (entry) {
      if (requireBranch && entry.branch !== branch) {
        throw new GitSetupError(`目录 ${dir} 检出的是分支 ${entry.branch ?? '(detached)'}，期望 ${branch}`)
      }
      return 'reused'
    }
    const staleAdminDir = await unfinishedWorktreeAdminDir(repoPath, dir)
    if (staleAdminDir === undefined) throw new GitSetupError(`目录 ${dir} 已存在，但不是仓库 ${repoPath} 的 worktree`)
    const tree = branchAlready ? branch : createFrom
    const extra = tree === undefined ? ['（目标分支还不存在，无法核对）'] : await filesOutsideTree(repoPath, dir, tree)
    if (extra !== undefined) {
      throw new GitSetupError(
        `目录 ${dir} 是上一次没建完的 worktree，但里面有分支 ${tree ?? branch} 之外的文件（${extra.slice(0, 5).join('、')}${extra.length > 5 ? ' 等' : ''}），没有自动清理；请手动处理后再试`
      )
    }
    await fs.rm(staleAdminDir, { recursive: true, force: true })
    await fs.rm(dir, { recursive: true, force: true })
  }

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
  // 「已登记但目录缺失」的残留（TK-72）：并发 add 里输家的登记可能留下来（目录被回滚），git 之后的
  // 每次 add 都以 missing but already registered 拒绝。同一状态连续两次重试还在（排除对方刚登记、
  // 还没建出目录的窗口）才清掉那条登记再重建，避免误删对方正在进行中的登记。
  let last: unknown
  let staleRegisteredSeen = 0
  for (let attempt = 0; attempt <= WORKTREE_ADD_RETRIES; attempt++) {
    try {
      await git(repoPath, args)
      return 'created'
    } catch (e) {
      last = e
      if (await worktreeSatisfies(repoPath, dir, branch, requireBranch)) return 'reused'
      const at = await branchCheckedOutAt(repoPath, branch).catch(() => undefined)
      if (at !== undefined && !(await sameDir(at, dir))) break // 永久冲突
      if (await registeredMissingWorktree(repoPath, dir)) {
        staleRegisteredSeen++
        if (staleRegisteredSeen >= 2) {
          staleRegisteredSeen = 0
          const admin = await registeredMissingAdminDir(repoPath, dir)
          if (admin !== undefined) await fs.rm(admin, { recursive: true, force: true }).catch(() => undefined)
        }
      } else {
        staleRegisteredSeen = 0
      }
      if (attempt < WORKTREE_ADD_RETRIES) await new Promise<void>((r) => setTimeout(r, WORKTREE_ADD_RETRY_MS))
    }
  }
  throw new GitSetupError(`创建 worktree ${dir}（分支 ${branch}）失败：${errText(last)}`)
}

/**
 * dir 是否处于「已登记但工作目录缺失」的残留（TK-72）：`git worktree list` 里有指向 dir 的登记、
 * 而 dir 不存在（git 标记为 prunable，之后的 add 一律被 missing but already registered 拒绝）。
 */
async function registeredMissingWorktree(repoPath: string, dir: string): Promise<boolean> {
  if (await fs.stat(dir).then(() => true, () => false)) return false
  return (await registeredMissingAdminDir(repoPath, dir)) !== undefined
}

/**
 * 「已登记但目录缺失」残留的登记目录（`.git/worktrees/<名字>`，TK-72）：登记的 gitdir 文件指向
 * `<dir>/.git`、而 dir 不存在。指向别的路径、登记不完整（没有 gitdir 文件）都不是，返回 undefined。
 * dir 不存在时两边都按「父目录的真实路径 + 目录名」比对，吸收 macOS /tmp → /private/tmp 的别名。
 */
async function registeredMissingAdminDir(repoPath: string, dir: string): Promise<string | undefined> {
  try {
    if (await fs.stat(dir).then(() => true, () => false)) return undefined
    const worktreesDir = path.resolve(await realpathOr(repoPath), (await git(repoPath, ['rev-parse', '--git-common-dir'])).trim(), 'worktrees')
    const expected = path.join(await realpathOr(path.dirname(dir)), path.basename(dir))
    for (const name of await fs.readdir(worktreesDir).catch(() => [])) {
      const adminDir = path.join(worktreesDir, name)
      const gitdirFile = path.join(adminDir, 'gitdir')
      if (!(await fs.stat(gitdirFile).then((s) => s.isFile(), () => false))) continue
      const registered = (await fs.readFile(gitdirFile, 'utf8')).trim()
      if (!registered.endsWith('/.git')) continue
      const registeredDir = registered.slice(0, -'/'.length - '.git'.length)
      const registeredReal = path.join(await realpathOr(path.dirname(registeredDir)), path.basename(registeredDir))
      if (registeredReal === expected) return adminDir
    }
  } catch {
    return undefined
  }
  return undefined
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

/**
 * `dir` 是不是本仓库「没建完的 worktree」，是则返回它的登记目录（`.git/worktrees/<名字>`，可能已经不存在）。
 * 识别依据（本机看板 TK-66）：`dir/.git` 是一个指针文件，指向本仓库 `.git/worktrees/` 下的某个登记目录，
 * 而调用方已经确认 `git worktree list` 里没有 dir——也就是 `git worktree add` 写完指针文件、登记完之前中断了。
 * 指向别处（别的仓库、子模块）、`.git` 是目录、或那个登记目录仍登记着别的路径时，不是这种残留，返回 undefined。
 */
async function unfinishedWorktreeAdminDir(repoPath: string, dir: string): Promise<string | undefined> {
  try {
    const gitfile = path.join(dir, '.git')
    if (!(await fs.stat(gitfile)).isFile()) return undefined
    const target = /^gitdir: (.+)$/m.exec(await fs.readFile(gitfile, 'utf8'))?.[1]?.trim()
    if (!target) return undefined
    const adminDir = path.resolve(dir, target)
    // 仓库目录本身可能是符号链接（macOS 的 /tmp → /private/tmp），git 写进指针文件的是真实路径，两边都按真实路径比
    const worktreesDir = path.resolve(await realpathOr(repoPath), (await git(repoPath, ['rev-parse', '--git-common-dir'])).trim(), 'worktrees')
    if ((await realpathOr(path.dirname(adminDir))) !== (await realpathOr(worktreesDir))) return undefined
    // 登记目录里已经有 gitdir 文件 = 它登记着一个路径（不是 dir，否则调用方早就认出来了）：属于别的 worktree，不能删
    if (await fs.stat(path.join(adminDir, 'gitdir')).then((s) => s.isFile(), () => false)) return undefined
    return adminDir
  } catch {
    return undefined
  }
}

/**
 * `dir` 里不在 `treeIsh`（分支或提交）里的文件（相对路径）；全部都在树里返回 undefined，核对不了返回原因。
 * 只看文件名：没建完的 worktree 里只可能有 git 自己检出的文件，多出来的都是别人放的，不能替用户删。
 */
async function filesOutsideTree(repoPath: string, dir: string, treeIsh: string): Promise<string[] | undefined> {
  const files = await listFiles(dir)
  if (files === undefined) return ['（读不了目录内容）']
  const tracked = new Set(
    (await git(repoPath, ['ls-tree', '-r', '--name-only', '-z', `refs/heads/${treeIsh}`]).catch(() => ''))
      .split('\0')
      .filter((f) => f !== '')
  )
  if (tracked.size === 0) return ['（读不到分支内容）']
  // 空目录记成 `名字/`：它对应树里的 gitlink（子模块，检出后是空目录）时才算树里的，否则不是检出来的
  const extra = files.filter((f) => (f.endsWith('/') ? !tracked.has(f.slice(0, -1)) : !tracked.has(f)))
  return extra.length === 0 ? undefined : extra
}

/**
 * dir 里的全部文件（相对路径，用 `/` 分隔），不含指向登记目录的 `.git` 文件本身；空目录记成 `名字/`。
 * 读不了（权限等）返回 undefined。
 */
async function listFiles(dir: string, rel = ''): Promise<string[] | undefined> {
  try {
    const out: string[] = []
    for (const ent of await fs.readdir(rel === '' ? dir : path.join(dir, rel), { withFileTypes: true })) {
      const r = rel === '' ? ent.name : `${rel}/${ent.name}`
      if (rel === '' && ent.name === '.git' && ent.isFile()) continue
      if (!ent.isDirectory()) {
        out.push(r)
        continue
      }
      const sub = await listFiles(dir, r)
      if (sub === undefined) return undefined
      if (sub.length === 0) out.push(`${r}/`)
      else out.push(...sub)
    }
    return out
  } catch {
    return undefined
  }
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
      // 主工作目录（检出主工作分支的目录，本机看板 TK-47）：与文件树 / 预览 / 讨论入库用的是同一个解析，保证会话和它们看的是同一个目录
      const dir = await integrationDirOf(cfg, (cwd, args) => git(cwd, [...args]))
      return { dir, branch: cfg.mainBranch }
    }
  }
}
