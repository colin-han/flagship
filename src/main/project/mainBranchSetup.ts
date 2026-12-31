import { branchPlanText, isBranchProblem } from '../../shared/repoBranch'
import { GitSetupError } from '../git/gitService'
import { applyRepoBranch, checkRepoBranch, type RepoBranchDeps, type RepoBranchPlan } from '../git/repoBranch'

/** 创建项目时主仓库的工作分支：先查清该怎么做，其余校验都通过后再动手（docs/requirements/multi-repo.md §1.3）。 */
export interface MainBranchSetup {
  /** 查远端并和本地比；有问题（连不上、两边各有新提交等）抛错，什么都不改 */
  plan(): Promise<RepoBranchPlan>
  /** 用远端的建出本地分支，或把落后的快进；做不成抛错 */
  apply(plan: RepoBranchPlan): Promise<void>
}

export function mainBranchSetup(deps: RepoBranchDeps, repo: { repoPath: string; mainBranch: string; remote?: string }, lastFetch: boolean): MainBranchSetup {
  const checked = (p: RepoBranchPlan): RepoBranchPlan => {
    if (!isBranchProblem(p, false)) return p
    const code = p.state === 'unreachable' ? 'REMOTE_UNREACHABLE' : p.state === 'choose-remote' ? 'REMOTE_CHOICE' : undefined
    const commits = [...(p.onlyLocal ?? []).map((c) => `- 本地：${c}`), ...(p.onlyRemote ?? []).map((c) => `- ${p.remote}：${c}`)]
    throw new GitSetupError([`主仓库的工作分支要先处理：${branchPlanText(p, false)}`, ...commits].join('\n'), { ...(code ? { code } : {}), branch: p.branch, ...(p.state === 'choose-remote' ? { remotes: p.remotes } : {}) })
  }
  return {
    plan: async () => checked(await checkRepoBranch(deps, repo.repoPath, repo.mainBranch, { sub: false, ...(repo.remote !== undefined ? { remote: repo.remote } : {}), ...(lastFetch ? { lastFetch } : {}) })),
    apply: async (p) => void checked(await applyRepoBranch(deps.git, repo.repoPath, p))
  }
}
