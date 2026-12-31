import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { newSubRepos, normalizeSubRepos, type SubRepoAddCheck } from '../../shared/subRepos'
import { findNestedRepos } from '../git/gitStatus'
import type { GitResultFn } from '../git/integrationDir'

/**
 * 找子仓库（docs/requirements/multi-repo.md §1）：扫描以仓库目录为准，向下两层；更深的由用户手工添加。
 * submodule、主仓库自己的 worktree（worktree 根目录放在仓库里时会扫到）都不是子仓库。只读。
 */

export interface SubRepoRoot {
  /** 仓库目录 */
  root: string
  /** 项目的 worktree 根目录：里面的都不算 */
  worktreeRoot?: string
}

const within = (p: string, root: string): boolean => {
  const rel = path.relative(root, p)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}
const real = (p: string): Promise<string> => realpath(p).catch(() => path.resolve(p))

type Kind = 'repo' | 'submodule' | 'own-worktree' | 'not-repo' | { unknown: string }

/** 主仓库的 git 公共目录；不是仓库返回 undefined */
async function commonDirOf(git: GitResultFn, dir: string): Promise<string | undefined> {
  const r = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return r.code === 0 ? real(r.stdout.trim()) : undefined
}

async function kindOf(git: GitResultFn, dir: string, mainCommon: string | undefined): Promise<Kind> {
  const r = await git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--show-superproject-working-tree'])
  if (r.code !== 0) {
    const hasGit = await lstat(path.join(dir, '.git')).then(() => true, () => false)
    return hasGit ? { unknown: r.stderr.trim() || '没有输出' } : 'not-repo'
  }
  const [top = '', common = '', superproject] = r.stdout.trim().split('\n')
  // `.git` 不存在时 git 会向上找到主仓库
  if ((await real(top)) !== (await real(dir))) return 'not-repo'
  if (superproject) return 'submodule'
  return mainCommon !== undefined && (await real(common)) === mainCommon ? 'own-worktree' : 'repo'
}

/** 自动扫描：向下两层找到的全部子仓库（相对路径，已排序） */
export async function scanSubRepos(git: GitResultFn, at: SubRepoRoot): Promise<string[]> {
  const root = await real(at.root)
  const worktrees = at.worktreeRoot ? await real(at.worktreeRoot) : undefined
  const candidates = (await findNestedRepos(root)).filter((rel) => worktrees === undefined || !within(path.join(root, rel), worktrees))
  if (candidates.length === 0) return []
  const common = await commonDirOf(git, root)
  const kinds = await Promise.all(candidates.map((rel) => kindOf(git, path.join(root, rel), common)))
  // 查不了的也列出来：由后面的检查写明原因，不当作没有
  return candidates.filter((_, i) => kinds[i] === 'repo' || typeof kinds[i] === 'object').sort()
}

/** 仓库目录里已经没有这个子仓库（目录不在，或不再是独立的仓库）；查不了时不算 */
export async function subRepoGone(git: GitResultFn, root: string, rel: string): Promise<boolean> {
  const dir = path.join(root, rel)
  if (!(await lstat(dir).then(() => true, () => false))) return true
  return (await kindOf(git, dir, undefined)) === 'not-repo'
}

/** 手工添加前的核对：input 是绝对路径或相对仓库目录的路径；listed 是列表里已有的。 */
export async function checkSubRepoAdd(git: GitResultFn, at: SubRepoRoot, input: string, listed: readonly string[]): Promise<SubRepoAddCheck> {
  const no = (reason: string): SubRepoAddCheck => ({ ok: false, reason })
  const text = input.trim()
  if (text === '') return no('请选择或填写一个子目录')
  const root = await real(at.root)
  const given = path.resolve(root, text)
  if (!(await lstat(given).then(() => true, () => false))) return no(`目录不存在：${text}`)
  const dir = await real(given)
  if (dir === root) return no('这是主仓库本身，要选它里面的子目录')
  if (!within(dir, root)) return no(`不在仓库目录里面：${text}`)
  let rel: string
  try {
    rel = normalizeSubRepos([{ path: path.relative(root, dir) }], '')?.[0]?.path ?? ''
  } catch (e) {
    return no(e instanceof Error ? e.message : String(e))
  }
  if (newSubRepos([rel], listed.map((p) => ({ path: p }))).length === 0) return no(`${rel} 已经在列表里`)
  if (at.worktreeRoot && within(dir, await real(at.worktreeRoot))) return no(`${rel} 在 worktree 根目录里，是 Flagship 建的目录`)
  const kind = await kindOf(git, dir, await commonDirOf(git, root))
  if (kind === 'not-repo') return no(`${rel} 不是独立的 git 仓库，只是仓库里的普通子目录`)
  if (kind === 'submodule') return no(`${rel} 是 submodule，不支持`)
  if (kind === 'own-worktree') return no(`${rel} 是主仓库自己的 worktree，不是子仓库`)
  if (typeof kind === 'object') return no(`读不了 ${rel} 的 git 信息：${kind.unknown}`)
  return { ok: true, path: rel }
}
