import { appendFile, lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { SubRepoConfig } from '../../shared/subRepos'
import { realGit } from '../artifacts/artifactGit'
import { findSubRepos, realDeps } from './gitStatus'
import type { GitResultFn } from './mainWorkDir'
import { CLONE_HINT, dirtyFiles, dirtyText, planFill, subRepoSource, type FillPlan, type FillTarget, type Mounted } from './subRepoMerge'
import { startPoint } from './subRepoStart'

/**
 * 各目录里补齐列表里的子仓库（docs/requirements/multi-repo.md §6）：缺的挂一个游离的 worktree，停在起点，不占用分支。
 * 主工作目录里 app 自己挂的跟着起点更新；会话目录里的在接受任务时更新（subRepoTidy.ts）。
 * 是不是 app 在主工作目录挂的看它自己的 git 目录里有没有标记：别人删掉重挂后标记随之消失。
 */

export const MOUNTS_FILE = 'sub-repo-mounts.json'
const MARKER = 'flagship-mounted'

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

/** 这个提交在某个分支、标签或远端跟踪分支里，删掉 worktree 不会丢 */
export async function onRef(git: GitResultFn, dir: string, commit: string): Promise<boolean> {
  return (await out(git, dir, ['for-each-ref', `--contains=${commit}`, '--format=%(refname)', 'refs/heads/', 'refs/tags/', 'refs/remotes/'])) !== ''
}

type Target = Omit<FillTarget, 'root'> & { main: string }

/**
 * 补进来的子仓库没被所在仓库忽略时，记进那个仓库的 info/exclude（TK-707）：否则它显示为未跟踪内容，
 * 目录被判为有改动，删除项目会被挡下。子仓库自己的改动由子仓库检查负责，不受影响。
 */
async function hide(git: GitResultFn, root: string, rel: string): Promise<void> {
  if (!(await out(git, root, ['status', '--porcelain', '--untracked-files=all', '--', rel])).startsWith('??')) return
  const file = path.join(await out(git, root, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'info', 'exclude')
  const line = `/${rel.replace(/[*?[\\]/g, '\\$&')}`
  const text = await readFile(file, 'utf8').catch(() => '')
  if (text.split('\n').includes(line)) return
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`)
}

/** 按计划挂上一个游离的 worktree。已经挂上、只是没能记进忽略规则的，记录照样返回，另附原因。 */
export async function mountSubRepo(git: GitResultFn, plan: Extract<FillPlan, { state: 'fill' }>, t: { root: string; rel: string; all: readonly SubRepoConfig[] }): Promise<{ record: MountRecord; problem?: string }> {
  const { root, rel } = t
  const { shared, start, dir } = plan
  // 目录没了、登记还在（目录重建过）时先清登记；本来没有登记则什么也不做
  if (!(await exists(dir))) await git(shared, ['worktree', 'remove', dir])
  await mkdir(path.dirname(dir), { recursive: true })
  await out(git, shared, ['worktree', 'add', '--detach', dir, start.commit])
  // 嵌在另一个子仓库里的，由子仓库检查按列表忽略
  let problem: string | undefined
  if (!t.all.some((o) => rel.startsWith(`${o.path}/`))) {
    await hide(git, root, rel).catch((e: unknown) => {
      problem = `已经补建，但没能写进所在仓库的 .git/info/exclude，它可能显示为未跟踪内容，需要手动加上 /${rel}（${e instanceof Error ? e.message : String(e)}）`
    })
  }
  const record = { path: rel, dir: await realpath(dir), repo: await out(git, dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']) }
  return { record, ...(problem !== undefined ? { problem } : {}) }
}

type Outcome = { record?: MountRecord; added?: boolean; problem?: string }

/** 检出着工作分支的切成游离状态，文件不动（工作分支只由 app 前进，不能被某个目录占着）；有改动时不切，返回原因。 */
async function releaseWorkBranch(git: GitResultFn, dir: string, t: Omit<FillTarget, 'root' | 'places'>): Promise<{ switched: boolean; problem?: string }> {
  const branch = (await git(dir, ['branch', '--show-current'])).stdout.trim()
  if (branch === '' || (branch !== t.mainBranch && branch !== t.repo.branch)) return { switched: false }
  const files = await dirtyFiles(git, dir, t.repo.path, t.all)
  if (files.length > 0) return { switched: false, problem: `检出着工作分支 ${branch}，而且${dirtyText(files)}，没有切开。工作分支只由 app 更新，请把改动提交到任务分支，或还原` }
  await out(git, dir, ['switch', '--quiet', '--detach'])
  return { switched: true }
}

const markerOf = async (git: GitResultFn, dir: string): Promise<string> => path.join(await out(git, dir, ['rev-parse', '--absolute-git-dir']), MARKER)

/** 处理主工作目录里的一个子仓库：缺的挂上，app 挂的更新到起点；做不了返回原因。 */
async function syncOne(git: GitResultFn, t: Target): Promise<Outcome> {
  const plan = await planFill(git, { ...t, root: t.main })
  if (plan.state === 'blocked') return { problem: plan.reason }
  if (plan.state === 'fill') {
    const added = await mountSubRepo(git, plan, { root: t.main, rel: t.repo.path, all: t.all })
    await writeFile(await markerOf(git, plan.dir), '')
    return { ...added, added: true }
  }

  const { dir, common, own } = plan
  const repoDir = await realpath(path.join(t.places.base.at(-1) ?? t.main, t.repo.path)).catch(() => undefined)
  // 仓库目录归用户使用，检出什么都不动
  if (own) return dir === repoDir || dir === (await subRepoSource(git, t.places.base, t.places.sessions, t.repo.path)) ? {} : { problem: '是独立克隆，不会跟着更新' }
  if (dir !== repoDir) {
    const r = await releaseWorkBranch(git, dir, t)
    if (r.problem !== undefined) return { problem: r.problem }
    // 切开以后不再随工作分支前进，改由 app 更新
    if (r.switched) await writeFile(await markerOf(git, dir), '')
  }
  if (!(await owned(git, dir))) return {}

  const record = { path: t.repo.path, dir, repo: common }
  const start = await startPoint(git, dir, t.repo, t.mainBranch)
  if ('problem' in start) return { record, problem: `${start.problem}，没有更新` }
  const head = await out(git, dir, ['rev-parse', 'HEAD'])
  if (head === start.commit) return { record }
  const files = await dirtyFiles(git, dir, t.repo.path, t.all)
  if (files.length > 0) return { record, problem: `${dirtyText(files)}，没有更新。处理掉以后自动跟上` }
  if (!(await onRef(git, dir, head))) return { record, problem: `当前提交 ${head.slice(0, 7)} 不在任何分支上，没有更新` }
  await out(git, dir, ['switch', '--quiet', '--no-overwrite-ignore', '--detach', start.commit])
  return { record }
}

export interface SyncResult {
  /** 目录里由 app 登记的全部（卸掉时用） */
  mounts: MountRecord[]
  /** 这次新挂的路径 */
  added: string[]
  /** 子仓库路径 → 做不了的原因 */
  problems: Record<string, string>
}

async function each(all: readonly SubRepoConfig[], one: (repo: SubRepoConfig) => Promise<Outcome>): Promise<SyncResult> {
  const result: SyncResult = { mounts: [], added: [], problems: {} }
  const failed: string[] = []
  // 外层在前：里层的子仓库要等外层挂好
  for (const repo of [...all].sort((a, b) => a.path.length - b.path.length)) {
    const outer = failed.find((f) => repo.path.startsWith(`${f}/`))
    try {
      const r = outer === undefined ? await one(repo) : { problem: `外层子仓库 ${outer} 还没补上，没有补建` }
      if (r.record) result.mounts.push(r.record)
      if (r.added) result.added.push(repo.path)
      if (r.problem) result.problems[repo.path] = r.problem
    } catch (e) {
      failed.push(repo.path)
      result.problems[repo.path] = e instanceof Error ? e.message : String(e)
    }
  }
  return result
}

export function syncSubRepoMounts(git: GitResultFn, o: Omit<Target, 'repo'>): Promise<SyncResult> {
  return each(o.all, (repo) => syncOne(git, { ...o, repo }))
}

/**
 * 会话目录、合并目录里只补缺的，并把检出着的工作分支切开；其余已有的内容都不动。
 * 目录不存在、或还不是 git 工作区的跳过：往里面放东西会让之后建 worktree 失败。
 */
export async function fillSessionSubRepos(git: GitResultFn, o: Omit<FillTarget, 'repo'> & { /** 会话正在工作：不切分支 */ busy?: boolean }): Promise<SyncResult> {
  if (!(await lstat(path.join(o.root, '.git')).then(() => true, () => false))) return { mounts: [], added: [], problems: {} }
  return each(o.all, async (repo) => {
    const plan = await planFill(git, { ...o, repo })
    if (plan.state === 'blocked') return { problem: plan.reason }
    if (plan.state === 'fill') return { ...(await mountSubRepo(git, plan, { root: o.root, rel: repo.path, all: o.all })), added: true }
    if (plan.own) return { problem: `是独立克隆，里面的提交 app 合不了。${CLONE_HINT}` }
    const r = o.busy ? undefined : await releaseWorkBranch(git, plan.dir, { ...o, repo })
    return { record: recordOf(repo.path, plan), ...(r?.problem !== undefined ? { problem: r.problem } : {}) }
  })
}

const recordOf = (rel: string, m: Mounted): MountRecord => ({ path: rel, dir: m.dir, repo: m.common })

/**
 * 初始化脚本执行之前：把子仓库都建好，脚本就不会自己去建重复的仓库和多余的分支。已有的不动。
 * 合并目录可能是整个搬过来的，里面的子仓库在本体那边还登记着旧位置，一并改过来。
 */
export async function mountBeforeSetup(git: GitResultFn, o: Omit<FillTarget, 'repo'> & { isMainWorkDir: boolean }): Promise<SyncResult> {
  if (o.isMainWorkDir) return syncSubRepoMounts(git, { ...o, main: o.root })
  for (const repo of o.all) {
    const plan = await planFill(git, { ...o, repo }).catch(() => undefined)
    if (plan?.state === 'present' && !plan.own) await git(plan.common, ['worktree', 'repair', plan.dir])
  }
  return fillSessionSubRepos(git, { ...o, busy: true })
}

/** 现在卸掉会丢东西的原因；可以卸返回 undefined。git worktree remove 自己会拒绝有未提交改动的。 */
async function lossIfRemoved(git: GitResultFn, dir: string): Promise<string | undefined> {
  const head = await out(git, dir, ['rev-parse', 'HEAD'])
  if (!(await onRef(git, dir, head))) return `当前提交 ${head.slice(0, 7)} 不在任何分支上`
  // 里面被忽略的仓库不会让 git 拒绝删除
  const inner = await findSubRepos(dir, realDeps, { maxDepth: 4, hidden: true, descend: true })
  return inner.length > 0 ? `里面还有别的仓库（${inner.join('、')}）` : undefined
}

const within = (p: string, root: string): boolean => {
  const rel = path.relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * 卸掉 app 挂的（归档、删除项目删 worktree 之后调用，删之前的子仓库检查看得到它们）：会丢东西的、
 * 在 keep（要删的 worktree）里且没删掉的保留；目录已经随 worktree 删掉的清掉登记。返回还留着的记录。
 */
export async function unmountSubRepos(git: GitResultFn, records: readonly MountRecord[], keep: readonly string[] = []): Promise<MountRecord[]> {
  const roots = await Promise.all(keep.map((k) => realpath(k).catch(() => k)))
  const kept: MountRecord[] = []
  // 里层在前
  for (const r of [...records].sort((a, b) => b.dir.length - a.dir.length)) {
    if (!(await exists(r.repo))) continue
    if (!(await exists(r.dir))) {
      await git(r.repo, ['worktree', 'remove', r.dir])
      continue
    }
    try {
      if (!(await owned(git, r.dir))) continue
      if (roots.some((root) => within(r.dir, root)) || (await lossIfRemoved(git, r.dir)) !== undefined || (await git(r.repo, ['worktree', 'remove', r.dir])).code !== 0) kept.push(r)
    } catch {
      kept.push(r)
    }
  }
  return kept
}

/** 卸掉这个项目记录过的（记录在项目数据目录里）。失败只记日志，不打断归档、删除。 */
export async function unmountProjectSubRepos(projectDir: string, keep: readonly string[]): Promise<void> {
  try {
    const kept = await unmountSubRepos(realGit(), await readMounts(projectDir), keep)
    for (const k of kept) console.warn(`[子仓库] 保留 ${k.dir}，没有卸掉`)
  } catch (e) {
    console.warn(`[子仓库] 卸掉失败：${e instanceof Error ? e.message : String(e)}`)
  }
}
