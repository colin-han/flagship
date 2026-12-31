import type { SubRepoConfig, SubRepoChange } from '../../shared/subRepos'
import { subRepoBranch } from '../../shared/subRepos'
import type { Task } from '../../shared/types'
import type { GitResultFn } from '../git/mainWorkDir'
import { mounted, subRepoSource, type SubRepoPlaces } from '../git/subRepoMerge'
import { startPoint, type StartPoint } from '../git/subRepoStart'

/** app 合并多仓库项目的任务时，关于子仓库的查询和准备（docs/requirements/multi-repo.md §3）。合并的流程在 appMerger.ts。 */
export interface MergeSubReposDeps {
  git: GitResultFn
  cfg: () => { subRepos?: readonly SubRepoConfig[]; mainBranch: string }
  places: () => Promise<SubRepoPlaces>
  /** 改了它的任务现在不能合并的原因 */
  blocked: (path: string) => Promise<string | undefined>
  /** 合并目录里缺的补上、检出着工作分支的切开；返回没做成的（路径 → 原因） */
  fill: (dir: string) => Promise<Record<string, string>>
  /** 负责人目录里是独立克隆、又有这个任务分支的子仓库：它的提交这里合不了 */
  clonesWith: (t: Pick<Task, 'assignee' | 'lastAssignee'>, branch: string) => Promise<string[]>
}

/** 任务改过、还没合入的一个子仓库 */
export interface PendingSubRepo {
  config: SubRepoConfig
  /** 子仓库的本体里能查到分支的一个目录 */
  shared: string
  start: StartPoint
  /** 工作分支 */
  branch: string
  /** 任务分支现在的提交 */
  head: string
}

/** 合并目录里的一个子仓库 */
export interface MergeDirSubRepo {
  path: string
  dir: string
  shared: string
  start: StartPoint
}

export class MergeSubRepos {
  constructor(private readonly d: MergeSubReposDeps) {}

  /** 项目有子仓库 */
  get on(): boolean {
    return this.list.length > 0
  }

  private get list(): readonly SubRepoConfig[] {
    return this.d.cfg().subRepos ?? []
  }

  private async tip(dir: string, branch: string): Promise<string | undefined> {
    const r = await this.d.git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }

  private async inside(dir: string, commit: string, ref: string): Promise<boolean> {
    const r = await this.d.git(dir, ['merge-base', '--is-ancestor', commit, ref])
    if (r.code > 1) throw new Error(`git merge-base 失败：${r.stderr.trim()}`)
    return r.code === 0
  }

  /**
   * 任务改过、还没合入的子仓库。以各仓库里的任务分支现在的提交为准，不只看请求合并时的记录：
   * 之后又提交的、请求时项目还没带上子仓库的，都不能漏掉。查不清的抛错，不当作没改。
   */
  async pending(t: Pick<Task, 'branch' | 'subRepoChanges' | 'assignee' | 'lastAssignee'>): Promise<PendingSubRepo[]> {
    const { mainBranch } = this.d.cfg()
    const recorded = t.subRepoChanges ?? []
    const lost = recorded.filter((c) => !this.list.some((r) => r.path === c.path))
    if (lost.length > 0) throw new Error(`任务改过的子仓库 ${lost.map((c) => c.path).join('、')} 已经不在子仓库列表里，合不了。请在项目设置 → 合并检查 → 子仓库里重新扫描或添加`)
    if (t.branch === undefined || !this.on) return []
    const places = await this.d.places()
    const out: PendingSubRepo[] = []
    for (const config of this.list) {
      const at = `子仓库 ${config.path}`
      const old = recorded.find((c) => c.path === config.path)
      const shared = await subRepoSource(this.d.git, places.base, places.sessions, config.path)
      if (shared === undefined) {
        if (old) throw new Error(`${at}：仓库目录和主工作目录里都没有它，合不了`)
        continue
      }
      const head = await this.tip(shared, t.branch)
      if (head === undefined && !old) continue
      const start = await startPoint(this.d.git, shared, config, mainBranch)
      if ('problem' in start) throw new Error(`${at}：${start.problem}`)
      if (head === undefined) {
        const known = (await this.d.git(shared, ['cat-file', '-e', `${old?.commit}^{commit}`])).code === 0
        if (old && known && (await this.inside(shared, old.commit, start.ref))) continue
        throw new Error(`${at}：任务分支 ${t.branch} 不在了，合不了`)
      }
      if (await this.inside(shared, head, start.ref)) continue
      out.push({ config, shared, start, branch: subRepoBranch(config, mainBranch), head })
    }
    // 请求合并时查过负责人的目录；那时项目还没带上子仓库的没有查过
    if (t.subRepoChanges === undefined) {
      const clones = await this.d.clonesWith(t, t.branch)
      if (clones.length > 0) throw new Error(`负责人目录里的子仓库 ${clones.join('、')} 是独立克隆，里面有这个任务的分支，app 合不了。请在项目设置 → 合并检查 → 子仓库里把它换成 worktree`)
    }
    return out
  }

  /** 改过的子仓库现在不能合并的原因 */
  async blocked(list: readonly PendingSubRepo[]): Promise<string | undefined> {
    for (const { config } of list) {
      const why = await this.d.blocked(config.path)
      if (why !== undefined) return `改了子仓库 ${config.path}，现在不能合并：${why}`
    }
    return undefined
  }

  /** 任务上的记录要不要更新；已经合入的保留 */
  recordOf(before: readonly SubRepoChange[] | undefined, list: readonly PendingSubRepo[]): SubRepoChange[] | undefined {
    const next = [...(before ?? []).filter((c) => !list.some((p) => p.config.path === c.path)), ...list.map((p) => ({ path: p.config.path, branch: p.branch, commit: p.head }))].sort((a, b) => (a.path < b.path ? -1 : 1))
    const key = (l: readonly SubRepoChange[]): string => JSON.stringify(l.map((c) => [c.path, c.branch, c.commit]))
    return key(next) === key([...(before ?? [])].sort((a, b) => (a.path < b.path ? -1 : 1))) ? undefined : next
  }

  async headOf(p: PendingSubRepo, branch: string): Promise<string | undefined> {
    return this.tip(p.shared, branch)
  }

  /** 合并目录里准备好全部子仓库。没改过的做不了就跳过，改过的（need）抛错。 */
  async prepare(root: string, need: readonly string[]): Promise<{ repos: MergeDirSubRepo[]; skipped: string[] }> {
    const { mainBranch } = this.d.cfg()
    const problems = await this.d.fill(root)
    const places = await this.d.places()
    const repos: MergeDirSubRepo[] = []
    const skipped: string[] = []
    // 外层在前
    for (const config of [...this.list].sort((a, b) => a.path.length - b.path.length)) {
      const m = await mounted(this.d.git, root, config.path)
      const shared = await subRepoSource(this.d.git, places.base, places.sessions, config.path)
      const start = shared === undefined ? undefined : await startPoint(this.d.git, shared, config, mainBranch)
      const why = 'problem' in m ? (problems[config.path] ?? m.problem) : m.own ? '是独立克隆，请在项目设置 → 合并检查 → 子仓库里把它换成 worktree' : start === undefined ? '仓库目录和主工作目录里都没有它' : 'problem' in start ? start.problem : undefined
      if (why === undefined && !('problem' in m) && shared !== undefined && start !== undefined && !('problem' in start)) repos.push({ path: config.path, dir: m.dir, shared, start })
      else if (need.includes(config.path)) throw new Error(`合并目录里的子仓库 ${config.path} 用不了：${why}`)
      else skipped.push(`${config.path}：${why}`)
    }
    return { repos, skipped }
  }
}
