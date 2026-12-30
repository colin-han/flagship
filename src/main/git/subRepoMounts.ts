import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { subRepoBranch, type SubRepoConfig } from '../../shared/subRepos'
import { realGit } from '../artifacts/artifactGit'
import type { GitResultFn } from './integrationDir'
import { changedFiles, mounted, sharedRepo, type SubRepoPlaces } from './subRepoMerge'

/**
 * 主工作目录里补齐登记过的子仓库（TK-667，docs/requirements/multi-repo.md §6）：缺的挂一个游离的 worktree（不占用分支），
 * 只更新 app 自己挂的。是不是 app 挂的看它自己的 git 目录里有没有标记：别人删掉重挂后标记随之消失。
 */

export const MOUNTS_FILE = 'sub-repo-mounts.json'
const MARKER = 'flagship-mounted'
const FILES_SHOWN = 5

/** app 挂过的一个子仓库 */
export interface MountRecord {
  path: string
  /** 挂在哪 */
  dir: string
  /** 所属仓库的 git 公共目录（删登记用） */
  repo: string
}

export async function readMounts(dataDir: string): Promise<MountRecord[]> {
  try {
    const v = JSON.parse(await readFile(path.join(dataDir, MOUNTS_FILE), 'utf8')) as { mounts?: MountRecord[] }
    return v.mounts ?? []
  } catch {
    return []
  }
}

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)

async function out(git: GitResultFn, cwd: string, args: readonly string[]): Promise<string> {
  const r = await git(cwd, args)
  if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout.trim()
}

/** dir 是 app 挂的、而且还是挂上时的样子（游离状态） */
async function owned(git: GitResultFn, dir: string): Promise<boolean> {
  const gitDir = await git(dir, ['rev-parse', '--absolute-git-dir'])
  if (gitDir.code !== 0 || !(await exists(path.join(gitDir.stdout.trim(), MARKER)))) return false
  return (await git(dir, ['symbolic-ref', '-q', 'HEAD'])).code !== 0
}

/** 缺失或空目录 */
async function vacant(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length === 0
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** 目标的上级目录不能经符号链接跑到主工作目录外面 */
async function inside(main: string, dir: string): Promise<boolean> {
  let parent = path.dirname(dir)
  while (!(await exists(parent))) parent = path.dirname(parent)
  const rel = path.relative(await realpath(main), await realpath(parent))
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

interface Target {
  main: string
  repo: SubRepoConfig
  all: readonly SubRepoConfig[]
  mainBranch: string
  places: SubRepoPlaces
}

/** 处理一个子仓库：新挂了返回记录；做不了返回原因。 */
async function syncOne(git: GitResultFn, t: Target): Promise<{ record?: MountRecord; problem?: string }> {
  const branch = subRepoBranch(t.repo, t.mainBranch)
  const ref = `refs/heads/${branch}`
  const dir = path.join(t.main, t.repo.path)
  if (await vacant(dir)) {
    const shared = await sharedRepo(git, t.places.base, t.places.sessions, t.repo.path)
    if (!shared) return { problem: '主工作目录里缺少它，但找不到共用的仓库（各目录里的都是独立克隆或没有它），app 不自动挂载' }
    if ((await git(shared, ['rev-parse', '--verify', '--quiet', ref])).code !== 0) return { problem: `主工作目录里缺少它，共用的仓库里没有工作分支 ${branch}` }
    if (!(await inside(t.main, dir))) return { problem: '目标位置指向主工作目录之外，没有挂载' }
    // 目录没了、登记还在（主工作目录重建过）时先清登记；本来没有登记则什么也不做
    if (!(await exists(dir))) await git(shared, ['worktree', 'remove', dir])
    await mkdir(path.dirname(dir), { recursive: true })
    await out(git, shared, ['worktree', 'add', '--detach', dir, ref])
    await writeFile(path.join(await out(git, dir, ['rev-parse', '--absolute-git-dir']), MARKER), '')
    return { record: { path: t.repo.path, dir: await realpath(dir), repo: await out(git, dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']) } }
  }

  const m = await mounted(git, t.main, t.repo.path)
  if ('problem' in m) return { problem: `目标位置已有其他内容，没有挂载（${m.problem}）` }
  if (!(await owned(git, m.dir))) return {}

  const head = await out(git, m.dir, ['rev-parse', 'HEAD'])
  const tip = (await git(m.dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).stdout.trim()
  if (tip === '') return { problem: `仓库里没有工作分支 ${branch}，没有更新` }
  if (head === tip) return {}
  const inner = t.all.filter((o) => o.path.startsWith(`${t.repo.path}/`)).map((o) => o.path.slice(t.repo.path.length + 1))
  const files = changedFiles((await git(m.dir, ['status', '--porcelain', '-z', '--untracked-files=all'])).stdout, inner)
  if (files.length > 0) return { problem: `有 ${files.length} 个文件的改动没提交（${files.slice(0, FILES_SHOWN).join('、')}），没有更新。处理掉以后自动跟上` }
  if ((await git(m.dir, ['merge-base', '--is-ancestor', head, tip])).code !== 0 && (await out(git, m.dir, ['for-each-ref', `--contains=${head}`, '--format=%(refname)', 'refs/heads/', 'refs/remotes/'])) === '') {
    return { problem: `当前提交 ${head.slice(0, 7)} 不在任何分支上，没有更新` }
  }
  await out(git, m.dir, ['switch', '--quiet', '--detach', tip])
  return {}
}

export interface SyncResult {
  mounts: MountRecord[]
  /** 子仓库路径 → 做不了的原因 */
  problems: Record<string, string>
}

export async function syncSubRepoMounts(git: GitResultFn, o: Omit<Target, 'repo'>): Promise<SyncResult> {
  const result: SyncResult = { mounts: [], problems: {} }
  // 外层在前：里层的子仓库要等外层挂好
  for (const repo of [...o.all].sort((a, b) => a.path.length - b.path.length)) {
    try {
      const r = await syncOne(git, { ...o, repo })
      if (r.record) result.mounts.push(r.record)
      if (r.problem) result.problems[repo.path] = r.problem
    } catch (e) {
      result.problems[repo.path] = e instanceof Error ? e.message : String(e)
    }
  }
  return result
}

/**
 * 卸掉 app 挂的（归档、删除项目删 worktree 时）：不强制删除，有改动的保留；目录已经没了的清掉登记。
 * 返回还留着的记录。
 */
export async function unmountSubRepos(git: GitResultFn, records: readonly MountRecord[]): Promise<MountRecord[]> {
  const kept: MountRecord[] = []
  for (const r of [...records].sort((a, b) => b.dir.length - a.dir.length)) {
    if (!(await exists(r.repo))) continue
    if (await exists(r.dir)) {
      if (!(await owned(git, r.dir))) continue
      if ((await git(r.repo, ['worktree', 'remove', r.dir])).code !== 0) kept.push(r)
    } else await git(r.repo, ['worktree', 'remove', r.dir])
  }
  return kept
}

/** 卸掉这个项目记录过的（记录在项目数据目录里） */
export async function unmountProjectSubRepos(projectDir: string): Promise<void> {
  const kept = await unmountSubRepos(realGit(), await readMounts(projectDir))
  for (const k of kept) console.warn(`[子仓库] 没能卸掉 ${k.dir}，保留`)
}
