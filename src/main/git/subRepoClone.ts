import { lstat, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { SubRepoConfig } from '../../shared/subRepos'
import { writeFileAtomic } from '../store/atomicFile'
import { parseWorktreeList, type GitResultFn } from './integrationDir'
import { dirtyFiles, dirtyText, mounted } from './subRepoMerge'
import { onRef } from './subRepoMounts'

/**
 * 会话目录里的独立克隆换成 worktree（docs/requirements/multi-repo.md §7）。用户确认后才做：
 * 先把本体还没有的提交取过去并核对都在，再只把 `.git` 换掉——工作区的文件（依赖、本地配置）一个都不动。
 * 换下来的 `.git` 留在备份目录里，不删除。换之前先记下来，中途退出后由 resumeCloneSwaps 接着做完或退回原样。
 */
export const SWAP_FILE = 'sub-repo-swap.json'
export const BACKUP_DIR = '.sub-repo-backup'

interface Swap {
  /** 会话目录里的子仓库 */
  dir: string
  /** 子仓库的本体 */
  source: string
  /** 备份目录：git = 换下来的 `.git`，wt = 建新 worktree 用的临时位置 */
  backup: string
  /** 换好后要切回的分支 */
  branch?: string
}

export interface ConvertInput {
  git: GitResultFn
  /** 项目数据目录 */
  dataDir: string
  /** 会话目录 */
  root: string
  repo: SubRepoConfig
  all: readonly SubRepoConfig[]
  mainBranch: string
  /** 子仓库的本体 */
  source: string
  /** 备份放在哪个目录下，要和会话目录在同一个卷 */
  backupRoot: string
  /** 备份名、保留分支名里用的会话标识 */
  role: string
  now: () => number
}

export interface ConvertResult {
  /** 没有同名可用、另起名字保留的分支 */
  saved: string[]
  backup: string
}

const has = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false)
const isFile = (p: string): Promise<boolean> => stat(p).then((s) => s.isFile(), () => false)

async function must(git: GitResultFn, cwd: string, args: readonly string[], what: string): Promise<string> {
  const r = await git(cwd, args)
  if (r.code !== 0) throw new Error(`${what}：${r.stderr.trim() || r.stdout.trim() || `git ${args[0]} 失败`}`)
  return r.stdout.trim()
}

const UNFINISHED = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply']

/** 现在不能换的原因；可以换返回 undefined。只读。 */
async function blocker(i: ConvertInput, dir: string): Promise<string | undefined> {
  const { git } = i
  const gitDir = path.join(dir, '.git')
  if (!(await stat(gitDir).then((s) => s.isDirectory(), () => false))) return '它的 git 数据不在自己的 .git 目录里'
  const files = await dirtyFiles(git, dir, i.repo.path, i.all)
  if (files.length > 0) return `${dirtyText(files)}，请先提交或还原`
  if ((await git(dir, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).code === 0) return '里面有 git stash 暂存的改动，请先取出来提交，或确认不要后清掉'
  for (const f of UNFINISHED) if (await has(path.join(gitDir, f))) return '里面有没做完的合并、变基等操作，请先完成或中止'
  if (await has(path.join(gitDir, 'modules'))) return '里面有 submodule，不支持'
  if (parseWorktreeList(await must(git, dir, ['worktree', 'list', '--porcelain'], '读不了它的 worktree')).length > 1) return '还有从它建出来的 worktree，请先移除'
  return undefined
}

const refsOf = async (git: GitResultFn, dir: string, ...prefixes: string[]): Promise<Array<{ ref: string; commit: string }>> =>
  (await must(git, dir, ['for-each-ref', '--format=%(objectname) %(refname)', ...prefixes], '读不了分支列表'))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => ({ commit: l.slice(0, l.indexOf(' ')), ref: l.slice(l.indexOf(' ') + 1) }))

/** 把克隆里的提交取到本体，本体没有的都放到分支上；取完逐个核对，缺一个就抛错。返回另起名字保留的分支。 */
async function carryOver(i: ConvertInput, dir: string, current: string): Promise<string[]> {
  const { git, source } = i
  const tmp = `refs/flagship-clone/${i.role}`
  const saved: string[] = []
  const clear = async (): Promise<void> => {
    for (const { ref } of await refsOf(git, source, `${tmp}/`)) await must(git, source, ['update-ref', '-d', ref], '清不掉临时引用')
  }
  await clear()
  try {
    await must(git, source, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', dir, `+refs/heads/*:${tmp}/heads/*`, `+refs/tags/*:${tmp}/tags/*`, `+HEAD:${tmp}/HEAD`], '取不到它的提交')
    const busy = new Set(parseWorktreeList(await must(git, source, ['worktree', 'list', '--porcelain'], '读不了子仓库本体的 worktree')).map((w) => w.branch))
    const fetched = await refsOf(git, source, `${tmp}/`)
    // 游离状态的 HEAD 放最后：多半已经在某个分支里
    for (const { ref } of fetched.sort((a, b) => Number(a.ref.endsWith('/HEAD')) - Number(b.ref.endsWith('/HEAD')))) {
      const commit = await must(git, source, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], `读不了 ${ref}`)
      const name = ref.slice(tmp.length + 1)
      const branch = name.startsWith('heads/') ? name.slice('heads/'.length) : undefined
      const kept = await onRef(git, source, commit)
      if (kept && branch !== current) continue
      if (branch !== undefined && branch !== i.mainBranch && branch !== i.repo.branch) {
        const mine = await git(source, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
        if (mine.code !== 0) {
          await must(git, source, ['branch', '--no-track', branch, commit], `建不出分支 ${branch}`)
          continue
        }
        const old = mine.stdout.trim()
        if (!kept && !busy.has(branch) && (await git(source, ['merge-base', '--is-ancestor', old, commit])).code === 0) {
          await must(git, source, ['update-ref', `refs/heads/${branch}`, commit, old], `更新不了分支 ${branch}`)
          continue
        }
      }
      if (kept) continue
      // 工作分支只由 app 更新；和本体的同名分支对不上的也不覆盖
      const base = `clone/${i.role}/${branch ?? name}`
      let free = base
      for (let n = 2; (await git(source, ['rev-parse', '--verify', '--quiet', `refs/heads/${free}`])).code === 0; n++) free = `${base}-${n}`
      await must(git, source, ['branch', '--no-track', free, commit], `建不出分支 ${free}`)
      saved.push(free)
    }
    const want = [...(await refsOf(git, dir, 'refs/heads/', 'refs/tags/')).map((r) => r.ref), 'HEAD']
    for (const ref of want) {
      const commit = await must(git, dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], `读不了它的 ${ref}`)
      if (!(await onRef(git, source, commit).catch(() => false))) throw new Error(`${ref} 上的提交 ${commit.slice(0, 7)} 没有取全`)
    }
    return saved
  } finally {
    await clear().catch(() => undefined)
  }
}

/** `.git` 已经换成新的：补上登记、重建暂存区，能切回原来的分支就切回。 */
async function finish(git: GitResultFn, s: Swap): Promise<void> {
  await must(git, s.source, ['worktree', 'repair', s.dir], '补不上 worktree 的登记')
  await must(git, s.dir, ['reset', '--quiet'], '重建不了暂存区')
  const head = await must(git, s.dir, ['rev-parse', 'HEAD'], '读不到当前的提交')
  if (s.branch !== undefined && (await git(s.dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${s.branch}`])).stdout.trim() === head) {
    // 切不回去（如分支检出在别处）就停在同一个提交上
    await git(s.dir, ['switch', '--quiet', s.branch])
  }
}

/** 退回原样：把新的 `.git` 挪回临时位置、旧的放回来，再删掉临时的 worktree。 */
async function rollback(git: GitResultFn, s: Swap): Promise<void> {
  const [now, old, wt] = [path.join(s.dir, '.git'), path.join(s.backup, 'git'), path.join(s.backup, 'wt')]
  if (await has(old)) {
    if (await isFile(now)) {
      await rename(now, path.join(wt, '.git'))
      await git(s.source, ['worktree', 'repair', wt])
    }
    await rename(old, now)
  }
  if (await has(path.join(wt, '.git'))) await git(s.source, ['worktree', 'remove', '--force', wt])
  await rm(s.backup, { recursive: true, force: true })
}

const swapFile = (dataDir: string): string => path.join(dataDir, SWAP_FILE)

export async function convertClone(i: ConvertInput): Promise<ConvertResult> {
  const { git, source } = i
  const m = await mounted(git, i.root, i.repo.path)
  if ('problem' in m) throw new Error(m.problem)
  if (!m.own) throw new Error('它已经是 worktree，不用换')
  if (m.dir === source) throw new Error('它就是子仓库的本体，不能换')
  const { dir } = m
  const why = await blocker(i, dir)
  if (why !== undefined) throw new Error(`没有换：${why}`)
  const head = await must(git, dir, ['rev-parse', '--verify', '--quiet', 'HEAD'], '读不到当前的提交')
  const current = (await git(dir, ['branch', '--show-current'])).stdout.trim()
  const saved = await carryOver(i, dir, current)

  const backup = path.join(i.backupRoot, `${i.role}-${i.repo.path.replaceAll('/', '-')}-${i.now()}`)
  const swap: Swap = { dir, source, backup, ...(current !== '' && current !== i.mainBranch && current !== i.repo.branch ? { branch: current } : {}) }
  await mkdir(backup, { recursive: true })
  await writeFileAtomic(swapFile(i.dataDir), `${JSON.stringify(swap, null, 2)}\n`)
  try {
    await must(git, source, ['worktree', 'add', '--no-checkout', '--detach', path.join(backup, 'wt'), head], '建不出 worktree')
    // 取提交期间又有了改动的不换
    const late = await blocker(i, dir)
    if (late !== undefined) throw new Error(late)
    if ((await must(git, dir, ['rev-parse', 'HEAD'], '读不到当前的提交')) !== head) throw new Error('刚刚又有了新提交')
    await rename(path.join(dir, '.git'), path.join(backup, 'git'))
    await rename(path.join(backup, 'wt', '.git'), path.join(dir, '.git'))
    await finish(git, swap)
    const files = await dirtyFiles(git, dir, i.repo.path, i.all)
    if (files.length > 0) throw new Error(`换好后和原来不一致，${dirtyText(files)}`)
  } catch (e) {
    await rollback(git, swap)
    await rm(swapFile(i.dataDir), { force: true })
    throw new Error(`没有换，已退回原样：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
  await rm(path.join(backup, 'wt'), { recursive: true, force: true })
  await rm(swapFile(i.dataDir), { force: true })
  return { saved, backup }
}

/** 打开项目时：上次换到一半退出的，已经换上新 `.git` 的接着做完，没换上的退回原样。返回给用户看的说明。 */
export async function resumeCloneSwaps(git: GitResultFn, dataDir: string): Promise<string | undefined> {
  const text = await readFile(swapFile(dataDir), 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  const s = JSON.parse(text) as Swap
  const swapped = (await isFile(path.join(s.dir, '.git'))) && (await has(path.join(s.backup, 'git')))
  if (swapped) {
    await finish(git, s)
    await rm(path.join(s.backup, 'wt'), { recursive: true, force: true })
  } else await rollback(git, s)
  await rm(swapFile(dataDir), { force: true })
  return swapped ? `上次把 ${s.dir} 换成 worktree 时中途退出，已接着做完；换下来的 .git 在 ${path.join(s.backup, 'git')}。` : `上次把 ${s.dir} 换成 worktree 时中途退出，已退回原样，可以重新换。`
}
