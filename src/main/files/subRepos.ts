import { access, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { RepoTreeResult, SubRepoInfo } from '../../shared/fileRefs'
import { findNestedRepos } from '../git/gitStatus'
import type { GitRunner } from '../update/selfUpdate'
import { repoTreeEntries } from './projectFiles'

/**
 * 主工作目录里挂着的子仓库（TK-610）：自带 `.git` 的嵌套目录，通常被主仓库忽略，主仓库的 `git ls-files` 看不到它里面的文件。
 * 这里只读：扫描位置与当前分支，按子仓库自己的 `git ls-files` 列文件，不对子仓库做任何写操作。
 */

/** 扫描子仓库并取当前分支（未检出分支时取提交号）；取不到分支信息的照样列出。 */
export async function listSubRepos(root: string, git: GitRunner): Promise<SubRepoInfo[]> {
  const rels = await findNestedRepos(root)
  return Promise.all(
    rels.map(async (path): Promise<SubRepoInfo> => {
      const dir = join(root, path)
      try {
        const branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
        if (branch !== 'HEAD') return { path, branch }
        return { path, commit: (await git(dir, ['rev-parse', '--short', 'HEAD'])).trim() }
      } catch {
        return { path }
      }
    })
  )
}

/** 一个子仓库的文件列表，路径带子仓库前缀（相对主工作目录）。只接受扫描得到的子仓库。 */
export async function subRepoTree(root: string, repo: string, git: GitRunner): Promise<RepoTreeResult> {
  if (!(await findNestedRepos(root)).includes(repo)) throw new Error(`子仓库不存在：${repo}`)
  const dir = join(root, repo)
  // `.git` 损坏时 git 会向上找到主仓库，列出来是空的或别人的内容：要当作失败
  const top = (await git(dir, ['rev-parse', '--show-toplevel'])).trim()
  if ((await realpath(top)) !== (await realpath(dir))) throw new Error(`${repo} 不是有效的 git 仓库`)
  const r = await repoTreeEntries(dir, git)
  return { files: r.files.map((f) => `${repo}/${f}`), truncated: r.truncated }
}

/** 相对路径位于哪个子仓库（最里层的那个）；在主仓库里返回 undefined。路径可以还不存在。 */
export async function subRepoOf(root: string, path: string): Promise<string | undefined> {
  const seg = path.split('/')
  for (let i = seg.length - 1; i > 0; i--) {
    const prefix = seg.slice(0, i).join('/')
    if (await access(join(root, prefix, '.git')).then(() => true, () => false)) return prefix
  }
  return undefined
}
