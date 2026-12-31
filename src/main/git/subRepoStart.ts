import { subRepoBranch, type SubRepoConfig } from '../../shared/subRepos'
import type { GitResultFn } from './integrationDir'

/**
 * 子仓库的起点（docs/requirements/multi-repo.md §2）：任务从哪个提交开始。有本地工作分支就是它，否则是远端默认分支。
 * 补建、更新、请求合并时的核对、巡检都用这里的结果。只读本机，不联网。
 */
export interface StartPoint {
  /** 给人看、也能直接用在 git 命令里的名字：`develop`、`origin/main` */
  name: string
  /** 完整引用名 */
  ref: string
  commit: string
}

export async function startPoint(git: GitResultFn, dir: string, repo: SubRepoConfig, mainBranch: string): Promise<StartPoint | { problem: string }> {
  const tipOf = async (ref: string): Promise<string | undefined> => {
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }
  const branch = subRepoBranch(repo, mainBranch)
  const work = `refs/heads/${branch}`
  const local = await tipOf(work)
  if (local !== undefined) return { name: branch, ref: work, commit: local }

  const remote = repo.remote ?? 'origin'
  const prefix = 'refs/remotes/'
  const head = await git(dir, ['symbolic-ref', '-q', `${prefix}${remote}/HEAD`])
  const ref = head.code === 0 ? head.stdout.trim() : ''
  const commit = ref === '' ? undefined : await tipOf(ref)
  if (commit !== undefined) return { name: ref.slice(prefix.length), ref, commit }
  return { problem: `没有本地工作分支 ${branch}，也找不到 ${remote} 的默认分支，不知道改动从哪里开始` }
}
