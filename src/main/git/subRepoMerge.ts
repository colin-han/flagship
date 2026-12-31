import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { subRepoBranch, type SubRepoChange, type SubRepoChangeView, type SubRepoConfig } from '../../shared/subRepos'
import type { GitResultFn } from './integrationDir'

/**
 * 子仓库改动的记录与合入核对（docs/requirements/multi-repo.md）。只读，不改任何仓库。
 * 查不了的一律当作有问题，不当作没改或已合入。
 */

/** 可能挂着子仓库的目录：主工作目录在前，其后是仓库目录与各会话目录 */
export type SubRepoRoots = readonly string[]

interface Mounted {
  dir: string
  /** git 数据就在这个目录里（独立克隆或本体），不是从别处挂过来的 worktree */
  own: boolean
}

const FILES_SHOWN = 5

/** 目录里有没有 `.git`（目录或 worktree 的文件）；没有就不是任何仓库的根。 */
const hasGitEntry = (dir: string): Promise<boolean> =>
  lstat(path.join(dir, '.git')).then(
    () => true,
    () => false
  )

const within = (p: string, root: string): boolean => {
  const rel = path.relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 打开 root 里的子仓库；没有或不是有效仓库时返回原因。 */
export async function mounted(git: GitResultFn, root: string, rel: string): Promise<Mounted | { problem: string; /** 目录里不是 git 仓库（而不是查询失败） */ notRepo?: boolean; /** 查询失败：查不了，不当作缺 */ unknown?: boolean }> {
  let dir: string
  let base: string
  try {
    base = await realpath(root)
    dir = await realpath(path.join(root, rel))
  } catch {
    return { problem: `目录不存在（${path.join(root, rel)}）` }
  }
  if (!within(dir, base)) return { problem: `指向了项目目录之外（${dir}）` }
  const r = await git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])
  const [top, common] = r.stdout.trim().split('\n')
  if (r.code !== 0 || !top || !common) {
    const err = r.stderr.trim()
    // 目录里没有 .git：不在任何仓库里，是没有这个仓库而不是查询失败。不看 git 的输出文案，语言环境无关
    if (!(await hasGitEntry(dir))) return { problem: `读不了 git 信息：${err || '没有输出'}`, notRepo: true }
    return { problem: `读不了 git 信息：${err || '没有输出'}`, unknown: true }
  }
  // `.git` 不存在或损坏时，git 会向上找到主仓库
  if ((await realpath(top).catch(() => top)) !== dir) return { problem: `${path.join(root, rel)} 不是独立的 git 仓库` }
  return { dir, own: within(await realpath(common).catch(() => common), base) }
}

/**
 * 找子仓库的本体（返回挂着它的一个目录；一般是仓库目录里的那份）：先找从别处挂过来的 worktree，它们共用同一份分支；
 * 都是独立克隆时，以主工作目录（其次是仓库目录）里的那份为准，会话自己的克隆不算。
 */
export async function sharedRepo(git: GitResultFn, base: SubRepoRoots, sessions: SubRepoRoots, rel: string): Promise<string | undefined> {
  let own: string | undefined
  for (const [i, root] of [...base, ...sessions].entries()) {
    const m = await mounted(git, root, rel)
    if ('problem' in m) continue
    if (!m.own) return m.dir
    if (i < base.length) own ??= m.dir
  }
  return own
}

type Containment = { state: 'merged' } | { state: 'missing' | 'unknown'; detail: string }

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)

/** 缺失或空目录；符号链接、文件都算有内容 */
async function vacant(dir: string): Promise<boolean> {
  try {
    return (await lstat(dir)).isDirectory() && (await readdir(dir)).length === 0
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** 目标的上级目录不能经符号链接跑到 root 外面；root 还没建出来时不用查 */
async function inside(root: string, dir: string): Promise<boolean> {
  if (!(await exists(root))) return true
  let parent = path.dirname(dir)
  while (!(await exists(parent))) parent = path.dirname(parent)
  return within(await realpath(parent), await realpath(root))
}

/** 能不能往一个目录里补建某个子仓库（TK-706）：实际补建和登记前核对用同一套判断。只读。 */
export type FillPlan =
  | { state: 'present'; dir: string }
  /** shared：从哪个仓库检出；ref：工作分支 */
  | { state: 'fill'; shared: string; ref: string; dir: string }
  | { state: 'blocked'; reason: string }

export interface FillTarget {
  root: string
  repo: SubRepoConfig
  all: readonly SubRepoConfig[]
  mainBranch: string
  places: SubRepoPlaces
}

export async function planFill(git: GitResultFn, t: FillTarget): Promise<FillPlan> {
  const dir = path.join(t.root, t.repo.path)
  if (!(await vacant(dir))) {
    const m = await mounted(git, t.root, t.repo.path)
    return 'problem' in m ? { state: 'blocked', reason: `目标位置已有其他内容，没有补建（${m.problem}）` } : { state: 'present', dir: m.dir }
  }
  // 外层子仓库缺而且补不了时，里层不能补：否则外层目录从此「有内容」
  for (const outer of t.all.filter((o) => t.repo.path.startsWith(`${o.path}/`))) {
    if ((await vacant(path.join(t.root, outer.path))) && (await planFill(git, { ...t, repo: outer })).state !== 'fill') {
      return { state: 'blocked', reason: `外层子仓库 ${outer.path} 还没补上，没有补建` }
    }
  }
  const branch = subRepoBranch(t.repo, t.mainBranch)
  const ref = `refs/heads/${branch}`
  const shared = await sharedRepo(git, t.places.base, t.places.sessions, t.repo.path)
  if (!shared) return { state: 'blocked', reason: '缺少它，但仓库目录和主工作目录里也没有（会话目录里的都是独立克隆），app 不自动补建' }
  if ((await git(shared, ['rev-parse', '--verify', '--quiet', ref])).code !== 0) return { state: 'blocked', reason: `缺少它，这个子仓库没有本地工作分支 ${branch}` }
  if (!(await inside(t.root, dir))) return { state: 'blocked', reason: '目标位置指向这个目录之外，没有补建' }
  return { state: 'fill', shared, ref, dir }
}

/** 登记前核对的结果（TK-702）：problems 是要写明的问题（只提示，不阻止登记）；unknown 是查不了的原因。 */
export interface RegistrationCheck {
  problems: string[]
  /** 缺这个仓库、保存后会自动补建的 worker 目录（TK-706） */
  willMount?: string[]
  unknown?: string
}

/**
 * 登记一个子仓库前，按它的工作分支核对请求合并会不会被拒（只读）：子仓库没有这个本地工作分支、
 * 哪些 worker 目录里缺这个仓库、找不到它的本体。没有问题返回空列表；查询失败单独给出原因，不当作没问题。
 */
export async function registrationCheck(
  git: GitResultFn,
  places: SubRepoPlaces,
  workers: ReadonlyArray<{ role: string; dir: string }>,
  repo: { path: string; branch?: string },
  mainBranch: string,
  /** 表单里全部子仓库（嵌套时判断外层能不能补） */
  all: readonly SubRepoConfig[] = [repo]
): Promise<RegistrationCheck> {
  const branch = subRepoBranch(repo, mainBranch)
  const problems: string[] = []
  const unknown: string[] = []
  const shared = await sharedRepo(git, places.base, places.sessions, repo.path)
  if (shared === undefined) {
    // 各处都查不了时，不能说成「找不到」
    const roots = [...places.base, ...places.sessions]
    const errs: string[] = []
    for (const root of roots) {
      const m = await mounted(git, root, repo.path)
      if ('problem' in m && m.unknown === true) errs.push(m.problem)
    }
    if (errs.length > 0) unknown.push(`查不了各目录里的这个子仓库：${errs[0]}`)
    else problems.push('仓库目录和主工作目录里都没有它，各会话目录里的都是独立克隆，没法核对合入')
  } else {
    const r = await git(shared, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    if (r.code === 1) problems.push(`没有本地工作分支 \`${branch}\``)
    else if (r.code !== 0) unknown.push(`查不了工作分支 \`${branch}\`：${r.stderr.trim() || '没有输出'}`)
  }
  const missing: string[] = []
  const willMount: string[] = []
  for (const w of workers) {
    const m = await mounted(git, w.dir, repo.path)
    if (!('problem' in m)) continue
    if (m.unknown === true) {
      unknown.push(`查不了 ${w.role} 目录：${m.problem}`)
      continue
    }
    // 目录还没建出来的，建好后会补；建出来了但不是 git 工作区的不补
    const usable = !(await exists(w.dir)) || (await hasGitEntry(w.dir))
    const fill = usable && (await planFill(git, { root: w.dir, repo, all, mainBranch, places })).state === 'fill'
    ;(fill ? willMount : missing).push(w.role)
  }
  if (missing.length > 0) problems.push(`这些 worker 目录里缺这个仓库：${missing.join('、')}`)
  return { problems, ...(willMount.length > 0 ? { willMount } : {}), ...(unknown.length > 0 ? { unknown: unknown.join('；') } : {}) }
}

/** 提交是否已在共用仓库的工作分支里 */
async function contained(git: GitResultFn, dir: string, commit: string, branch: string): Promise<Containment> {
  const ref = `refs/heads/${branch}`
  if ((await git(dir, ['rev-parse', '--verify', '--quiet', ref])).code !== 0) return { state: 'unknown', detail: `没有本地工作分支 ${branch}` }
  if ((await git(dir, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])).code !== 0) return { state: 'missing', detail: '仓库目录里的子仓库没有这个提交（可能只在某个独立克隆里）' }
  const r = await git(dir, ['merge-base', '--is-ancestor', commit, ref])
  if (r.code === 0) return { state: 'merged' }
  return r.code === 1 ? { state: 'missing', detail: `还没合入工作分支 ${branch}` } : { state: 'unknown', detail: `git merge-base 失败：${r.stderr.trim()}` }
}

export interface SubRepoPlaces {
  /** 主工作目录、仓库目录（按先后） */
  base: SubRepoRoots
  /** 各会话目录 */
  sessions: SubRepoRoots
}

/** `git status --porcelain -z` → 改动的文件；ignore 是登记在它里面的其他子仓库 */
export function changedFiles(out: string, ignore: readonly string[]): string[] {
  const parts = out.split('\0')
  const files: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string
    if (entry === '') continue
    if (/[RC]/.test(entry.slice(0, 2))) i++ // 下一项是改名前的路径
    const file = entry.slice(3).replace(/\/$/, '')
    if (!ignore.some((p) => file === p || file.startsWith(`${p}/`))) files.push(file)
  }
  return files
}

/** 检查 worker 目录里的一个子仓库：有改动返回记录，没有返回 undefined，有问题返回原因。 */
async function inspect(git: GitResultFn, root: string, places: SubRepoPlaces, repo: SubRepoConfig, all: readonly SubRepoConfig[], mainBranch: string, taskBranch: string | undefined): Promise<SubRepoChange | { problem: string } | undefined> {
  const branch = subRepoBranch(repo, mainBranch)
  const m = await mounted(git, root, repo.path)
  if ('problem' in m) return { problem: `${m.problem}。先在你的目录里把它准备好；这个项目已不用它的话，请用户在项目设置里取消登记` }
  const { dir } = m
  const want = taskBranch ? `任务分支 \`${taskBranch}\`` : '任务分支'

  const status = await git(dir, ['status', '--porcelain', '-z', '--untracked-files=all'])
  if (status.code !== 0) return { problem: `查不了有没有未提交的改动：${status.stderr.trim()}` }
  const inner = all.filter((o) => o.path.startsWith(`${repo.path}/`)).map((o) => o.path.slice(repo.path.length + 1))
  const files = changedFiles(status.stdout, inner)
  if (files.length > 0) return { problem: `有 ${files.length} 个文件的改动没提交（${files.slice(0, FILES_SHOWN).join('、')}${files.length > FILES_SHOWN ? ' 等' : ''}）。在 ${dir} 里提交到${want}，不需要的还原或删掉` }

  const shared = await sharedRepo(git, places.base, places.sessions, repo.path)
  if (!shared) return { problem: '仓库目录和主工作目录里都没有它，各会话目录里的都是独立克隆，没法核对合入' }

  const commitOf = async (rev: string): Promise<string | undefined> => {
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }
  const head = await commitOf('HEAD')
  if (!head) return { problem: `读不到 ${dir} 当前的提交` }

  const tip = taskBranch ? await commitOf(`refs/heads/${taskBranch}`) : undefined
  // 当前提交不在任务分支上：要么没改过，要么改在了别处
  if (tip === undefined || (await git(dir, ['merge-base', '--is-ancestor', head, tip])).code !== 0) {
    const h = await contained(git, shared, head, branch)
    if (h.state === 'unknown') return { problem: h.detail }
    // 独立克隆刚拉取过、仓库目录里的子仓库还没更新时，以远端跟踪分支为准；本地的新提交不会出现在那里
    const pulled = h.state === 'missing' && (await git(dir, ['merge-base', '--is-ancestor', head, `refs/remotes/origin/${branch}`])).code === 0
    if (h.state === 'missing' && !pulled) {
      const cur = (await git(dir, ['branch', '--show-current'])).stdout.trim()
      return { problem: `有新提交不在${want}上：现在是${cur ? `分支 \`${cur}\`` : `游离状态（${head.slice(0, 7)}）`}。是本任务的改动就在 ${dir} 里移到${want}；是别的任务的，执行 \`git switch --detach ${branch}\` 回到工作分支` }
    }
  }
  if (tip === undefined) return undefined
  const t = await contained(git, shared, tip, branch)
  if (t.state === 'unknown') return { problem: t.detail }
  return t.state === 'merged' ? undefined : { path: repo.path, branch, commit: tip }
}

/** 查 worker 目录里每个已登记的子仓库；任何一个有问题都抛错并逐个写明。 */
export async function collectSubRepoChanges(
  git: GitResultFn,
  input: { root: string; places: SubRepoPlaces; repos: readonly SubRepoConfig[]; mainBranch: string; taskBranch?: string }
): Promise<SubRepoChange[]> {
  const changes: SubRepoChange[] = []
  const problems: string[] = []
  for (const repo of input.repos) {
    const r = await inspect(git, input.root, input.places, repo, input.repos, input.mainBranch, input.taskBranch)
    if (r === undefined) continue
    if ('problem' in r) problems.push(`- \`${repo.path}\`：${r.problem}`)
    else changes.push(r)
  }
  if (problems.length > 0) throw new Error(`子仓库还有问题，处理后再请求合并：\n${problems.join('\n')}`)
  return changes
}

/** 逐个核对记下的提交是否已在共用仓库的工作分支里。 */
export async function checkSubRepoChanges(git: GitResultFn, places: SubRepoPlaces, changes: readonly SubRepoChange[]): Promise<SubRepoChangeView[]> {
  const out: SubRepoChangeView[] = []
  for (const c of changes) {
    const dir = await sharedRepo(git, places.base, places.sessions, c.path)
    out.push({ ...c, ...(dir ? await contained(git, dir, c.commit, c.branch) : { state: 'unknown' as const, detail: '仓库目录和主工作目录里都没有它，各会话目录里的都是独立克隆' }) })
  }
  return out
}
