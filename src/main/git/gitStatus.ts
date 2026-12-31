import { execBounded, type BoundedExecError } from '../proc/boundedExec'
import { promises as fs } from 'node:fs'
import { recordExec } from '../execStats'
import path from 'node:path'
import {
  GIT_COMMIT_LIMIT,
  GIT_TIMEOUT_MS,
  type BranchCompare,
  type BranchVsRemote,
  type GitCommit,
  type GitCounts,
  type GitDiff,
  type GitFileChange,
  type GitSessionEntry,
  type GitSnapshot,
  type NestedRepoStatus,
  type RepoStatus,
  type WorktreeStatus
} from '../../shared/git'

/** 只读 git 调用：失败（含超时）抛错。可注入，测试用假实现。 */
export type GitRun = (cwd: string, args: string[]) => Promise<string>

export interface GitFs {
  /** 目录下的子目录名；读取失败返回空 */
  subdirs: (dir: string) => Promise<string[]>
  /** 路径是否存在 */
  exists: (p: string) => Promise<boolean>
  /** 文件修改时间（毫秒）；不存在返回 undefined */
  mtimeMs: (p: string) => Promise<number | undefined>
}

export interface GitDeps {
  run: GitRun
  fs: GitFs
}

export const realRun: GitRun = async (cwd, args) => {
  recordExec(`git:${args[0] ?? ''}`)
  try {
    return (await execBounded('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } })).stdout
  } catch (e) {
    const err = e as BoundedExecError
    throw new Error(err.killed ? `git ${args[0]} 超时（${GIT_TIMEOUT_MS / 1000} 秒）` : err.stderr?.trim() || err.message, { cause: e })
  }
}

export const realFs: GitFs = {
  subdirs: async (dir) => {
    try {
      return (await fs.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      return []
    }
  },
  exists: async (p) => {
    try {
      await fs.access(p)
      return true
    } catch {
      return false
    }
  },
  mtimeMs: async (p) => {
    try {
      return (await fs.stat(p)).mtimeMs
    } catch {
      return undefined
    }
  }
}

export const realDeps: GitDeps = { run: realRun, fs: realFs }

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 分支 / 引用名不能以 - 开头（避免被当作 git 选项）。 */
export function assertRefName(ref: string): void {
  const hasControl = [...ref].some((ch) => ch.charCodeAt(0) < 0x20 || ch === ' ')
  if (ref === '' || ref.startsWith('-') || hasControl) throw new Error(`非法的分支名：${ref}`)
}

// ---- 解析（纯函数） ----

export interface ParsedStatus {
  branch: string | null
  sha?: string
  counts: GitCounts
  files: GitFileChange[]
}

/** 解析 `git status --porcelain=v2 --branch` 的输出。 */
export function parseStatusV2(out: string): ParsedStatus {
  const counts: GitCounts = { staged: 0, modified: 0, untracked: 0, conflicted: 0 }
  const files: GitFileChange[] = []
  let branch: string | null = null
  let sha: string | undefined
  for (const line of out.split('\n')) {
    if (line === '') continue
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim()
      if (oid !== '(initial)') sha = oid.slice(0, 7)
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim()
      branch = head === '(detached)' ? null : head
    } else if (line.startsWith('# ')) {
      continue
    } else if (line.startsWith('? ')) {
      counts.untracked++
      files.push({ status: '??', path: line.slice(2) })
    } else if (line.startsWith('u ')) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const parts = line.split(' ')
      counts.conflicted++
      files.push({ status: parts[1] ?? 'UU', path: parts.slice(10).join(' ') })
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      // 1 XY sub mH mI mW hH hI path；2 XY sub mH mI mW hH hI Xscore path\torigPath
      const parts = line.split(' ')
      const xy = parts[1] ?? '..'
      const rest = line.startsWith('1 ') ? parts.slice(8).join(' ') : parts.slice(9).join(' ')
      const p = line.startsWith('2 ') ? (rest.split('\t')[0] ?? rest) : rest
      if (xy[0] !== '.') counts.staged++
      if (xy[1] !== '.') counts.modified++
      files.push({ status: xy.replace(/\./g, ' '), path: p })
    }
  }
  return { branch, ...(sha ? { sha } : {}), counts, files }
}

/** 解析 `rev-list --left-right --count L...R` 的输出 `<left>\t<right>`。 */
export function parseLeftRight(out: string): { left: number; right: number } {
  const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(out)
  if (!m) throw new Error(`无法解析 rev-list 输出：${out.trim()}`)
  return { left: Number(m[1]), right: Number(m[2]) }
}

/** 解析 `log --format=%h%x09%p%x09%s`（可选第四列 %ct）。 */
export function parseCommits(out: string): GitCommit[] {
  return out
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const [sha = '', parents = '', subject = '', ct] = l.split('\t')
      const time = ct !== undefined && /^\d+$/.test(ct) ? Number(ct) : undefined
      return { sha, subject, ...(time === undefined ? {} : { time }), ...(parents.trim().split(/\s+/).filter(Boolean).length > 1 ? { merge: true } : {}) }
    })
}

// ---- 采集 ----

async function refExists(deps: GitDeps, cwd: string, ref: string): Promise<boolean> {
  try {
    await deps.run(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return true
  } catch {
    return false
  }
}

/**
 * 只由提交号决定的结果（ahead/behind、提交说明）跨快照复用（TK-577）：提交号不变结果就不变，引用一动键就变。
 * 按 deps 分开存放；超过上限丢最早的。
 */
const DERIVED_MAX = 500
const derivedCache = new WeakMap<GitDeps, Map<string, unknown>>()

async function derived<T>(deps: GitDeps, key: string, load: () => Promise<T>): Promise<T> {
  let cache = derivedCache.get(deps)
  if (!cache) derivedCache.set(deps, (cache = new Map()))
  if (cache.has(key)) return cache.get(key) as T
  const value = await load()
  cache.set(key, value)
  if (cache.size > DERIVED_MAX) cache.delete(cache.keys().next().value as string)
  return value
}

/** 引用当前指向的完整提交号；不存在返回 undefined。 */
async function oidOf(deps: GitDeps, cwd: string, ref: string): Promise<string | undefined> {
  try {
    return (await deps.run(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || undefined
  } catch {
    return undefined
  }
}

async function countsBetween(deps: GitDeps, cwd: string, base: string, head: string): Promise<GitDiff> {
  const { left, right } = parseLeftRight(await deps.run(cwd, ['rev-list', '--left-right', '--count', `${base}...${head}`, '--']))
  return { ahead: right, behind: left }
}

/** 本地分支 / 远端分支的差异；left = base 独有，right = head 独有。 */
async function diffOf(deps: GitDeps, cwd: string, base: string, head: string): Promise<GitDiff> {
  if (!(await refExists(deps, cwd, base))) return { ahead: 0, behind: 0, missing: true }
  return countsBetween(deps, cwd, base, head)
}

/**
 * 一个仓库（工作目录）的状态：分支、工作区计数与文件、相对 mainBranch 的 ahead/behind、最近提交。出错只影响该项。
 * 工作区状态每次都读；传了 mainOid（同一仓库的多个 worktree 共用一次解析）时，差异与最近提交按提交号复用。
 */
export async function repoStatus(dir: string, mainBranch: string, deps: GitDeps = realDeps, mainOid?: Promise<string | undefined>): Promise<RepoStatus> {
  const base: RepoStatus = { path: dir, branch: null, counts: { staged: 0, modified: 0, untracked: 0, conflicted: 0 }, files: [] }
  let head: string | undefined
  try {
    const out = await deps.run(dir, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'])
    Object.assign(base, parseStatusV2(out))
    head = /^# branch\.oid ([0-9a-z]{40,})$/m.exec(out)?.[1]
  } catch (e) {
    return { ...base, error: errMsg(e) }
  }
  const main = head === undefined ? undefined : await mainOid
  try {
    base.vsMain = head !== undefined && main !== undefined ? await derived(deps, `counts\0${dir}\0${main}\0${head}`, () => countsBetween(deps, dir, main, head)) : await diffOf(deps, dir, mainBranch, 'HEAD')
  } catch (e) {
    base.error = errMsg(e)
  }
  try {
    const last = async (): Promise<GitCommit | undefined> => parseCommits(await deps.run(dir, ['log', '-1', '--format=%h%x09%p%x09%s%x09%ct']))[0]
    const c = head === undefined ? await last() : await derived(deps, `last\0${dir}\0${head}`, last)
    if (c) base.last = c
  } catch {
    // 空仓库没有提交：不算错误
  }
  return base
}

/** 隐藏目录、依赖与构建产物不扫描子仓库。 */
const SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', 'dist', 'out', 'build', 'target'])

/** worktree 根目录下深度 ≤ maxDepth、自带 .git 的子目录（找到后不再向下）。返回相对路径。 */
export async function findNestedRepos(
  root: string,
  deps: GitDeps = realDeps,
  opts: { maxDepth?: number; /** 隐藏目录与构建产物也看 */ hidden?: boolean; /** 找到仓库后继续向下找 */ descend?: boolean } = {}
): Promise<string[]> {
  const maxDepth = opts.maxDepth ?? 2
  const found: string[] = []
  const walk = async (rel: string, depth: number): Promise<void> => {
    const dir = path.join(root, rel)
    for (const name of (await deps.fs.subdirs(dir)).sort()) {
      if (!opts.hidden && (name.startsWith('.') || SKIP_DIRS.has(name))) continue
      const childRel = rel === '' ? name : path.join(rel, name)
      const isRepo = await deps.fs.exists(path.join(root, childRel, '.git'))
      if (isRepo) found.push(childRel)
      if ((!isRepo || opts.descend) && depth < maxDepth) await walk(childRel, depth + 1)
    }
  }
  await walk('', 1)
  return found
}

/** worktree 的状态：根目录 + 嵌套子仓库（与同名主工作分支比较，子仓库没有该分支时 vsMain.missing）。 */
export async function worktreeStatus(dir: string, mainBranch: string, deps: GitDeps = realDeps, mainOid?: Promise<string | undefined>): Promise<WorktreeStatus> {
  const [self, rels] = await Promise.all([repoStatus(dir, mainBranch, deps, mainOid), findNestedRepos(dir, deps)])
  const nested: NestedRepoStatus[] = await Promise.all(rels.map(async (rel) => ({ ...(await repoStatus(path.join(dir, rel), mainBranch, deps)), rel })))
  return { ...self, nested }
}

/** 主工作分支与远端的差异：上游取 `<branch>@{upstream}`，没有就用 `origin/<branch>`；都没有则"无远端"。 */
export async function branchVsRemote(repo: string, branch: string, deps: GitDeps = realDeps): Promise<BranchVsRemote> {
  try {
    assertRefName(branch)
    let remoteRef: string | undefined
    try {
      remoteRef = (await deps.run(repo, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`])).trim() || undefined
    } catch {
      remoteRef = undefined
    }
    if (!remoteRef && (await refExists(deps, repo, `refs/remotes/origin/${branch}`))) remoteRef = `origin/${branch}`
    if (!remoteRef) return { ahead: 0, behind: 0, noRemote: true }
    const { left, right } = parseLeftRight(await deps.run(repo, ['rev-list', '--left-right', '--count', `${remoteRef}...${branch}`, '--']))
    const commonDir = (await deps.run(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => '')).trim()
    const fetchedAt = commonDir ? await deps.fs.mtimeMs(path.join(commonDir, 'FETCH_HEAD')) : undefined
    return { remoteRef, ahead: right, behind: left, ...(fetchedAt === undefined ? {} : { fetchedAt }) }
  } catch (e) {
    return { ahead: 0, behind: 0, error: errMsg(e) }
  }
}

/** 两个分支的差异与各自独有的提交（最多 50 条，标出合并提交）。 */
export async function compareBranches(repo: string, a: string, b: string, deps: GitDeps = realDeps): Promise<BranchCompare> {
  assertRefName(a)
  assertRefName(b)
  const { left, right } = parseLeftRight(await deps.run(repo, ['rev-list', '--left-right', '--count', `${a}...${b}`, '--']))
  const list = async (range: string): Promise<GitCommit[]> =>
    parseCommits(await deps.run(repo, ['log', `-n${GIT_COMMIT_LIMIT}`, '--format=%h%x09%p%x09%s%x09%ct', range, '--']))
  const [onlyA, onlyB] = await Promise.all([list(`${b}..${a}`), list(`${a}..${b}`)])
  return { a, b, ahead: left, behind: right, onlyA, onlyB }
}

/** 本地与远端分支名（供选择 git 主工作分支）；去掉 `origin/HEAD`。 */
export async function listBranches(repo: string, deps: GitDeps = realDeps): Promise<string[]> {
  const out = await deps.run(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])
  return out.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.endsWith('/HEAD'))
}

/** `git fetch --prune <remote>`：只更新远端跟踪引用。remote 缺省取 origin。 */
export async function fetchRemote(repo: string, remote = 'origin', deps: GitDeps = realDeps): Promise<void> {
  assertRefName(remote)
  await deps.run(repo, ['fetch', '--prune', remote])
}

export interface SnapshotInput {
  repoPath: string
  mainBranch: string
  /** 项目的发布分支；缺省或与主工作分支相同时不比较 */
  releaseBranch?: string
  sessions: { session: string; role: string; cwdKind: 'worktree' | 'integration'; cwd: string }[]
  now?: number
  /** worktree 状态的缓存时长（毫秒）；缺省 0 = 不缓存 */
  cacheMs?: number
}

const worktreeCache = new Map<string, { at: number; p: Promise<WorktreeStatus> }>()

/**
 * 整个项目的 Git 快照：同一目录只采集一次，各部分错误隔离（一项失败不影响其他项）。
 */
export async function snapshotProject(input: SnapshotInput, deps: GitDeps = realDeps): Promise<GitSnapshot> {
  const cache = new Map<string, Promise<WorktreeStatus>>()
  const now = input.now ?? Date.now()
  // 各会话的 worktree 同属项目仓库，主工作分支的提交号整个快照只解析一次（嵌套子仓库各查各的）
  let main: Promise<string | undefined> | undefined
  const mainOid = (): Promise<string | undefined> => (main ??= oidOf(deps, input.repoPath, input.mainBranch))
  const statusOf = (dir: string): Promise<WorktreeStatus> => {
    let p = cache.get(dir)
    if (!p) {
      // 按仓库缓存一小段时间：多个窗口 / 看板变化触发的连续刷新共用一次采集（TK-81）。
      const key = `${input.mainBranch}\0${dir}`
      const hit = input.cacheMs ? worktreeCache.get(key) : undefined
      if (hit && now - hit.at < (input.cacheMs ?? 0)) p = hit.p
      else {
        p = worktreeStatus(dir, input.mainBranch, deps, mainOid())
        if (input.cacheMs) {
          worktreeCache.set(key, { at: now, p })
          p.catch(() => worktreeCache.delete(key))
        }
      }
      cache.set(dir, p)
    }
    return p
  }
  const [remote, vsRelease, sessions] = await Promise.all([
    branchVsRemote(input.repoPath, input.mainBranch, deps),
    (async (): Promise<GitSnapshot['vsRelease']> => {
      const rb = input.releaseBranch?.trim()
      if (!rb || rb === input.mainBranch) return undefined
      try {
        assertRefName(rb)
        const [base, head] = await Promise.all([oidOf(deps, input.repoPath, rb), mainOid()])
        // 拿不到提交号（分支不存在等）就走原来的查法，不缓存
        if (base === undefined || head === undefined) return { branch: rb, diff: await diffOf(deps, input.repoPath, rb, input.mainBranch) }
        return { branch: rb, diff: await derived(deps, `counts\0${input.repoPath}\0${base}\0${head}`, () => countsBetween(deps, input.repoPath, base, head)) }
      } catch (e) {
        return { branch: rb, error: errMsg(e) }
      }
    })(),
    Promise.all(
      input.sessions
        .filter((s) => s.cwd !== '')
        .map(async (s): Promise<GitSessionEntry> => ({ session: s.session, role: s.role, cwdKind: s.cwdKind, status: await statusOf(s.cwd) }))
    )
  ])
  return { at: input.now ?? Date.now(), mainBranch: input.mainBranch, remote, ...(vsRelease ? { vsRelease } : {}), sessions }
}
