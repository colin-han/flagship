/**
 * 一个仓库的工作分支：本地和远端各有没有、该怎么做（docs/requirements/multi-repo.md §1.3）。
 * 判断在主进程（src/main/git/repoBranch.ts），这里是结果和给用户看的文字。
 */

export type RepoBranchState =
  /** 本地没有、远端有：拉取下来建同名本地分支 */
  | 'use-remote'
  /** 用本地的：远端没有、两边一样、本地领先，或没有远端 */
  | 'use-local'
  /** 本地落后：快进到远端最新 */
  | 'update'
  /** 本地落后，但正被检出且有没提交的改动 */
  | 'update-blocked'
  /** 两边各有新提交 */
  | 'diverged'
  /** 两边都没有 */
  | 'none'
  /** 有远端但没有 origin，要用户选用哪个 */
  | 'choose-remote'
  /** 连不上远端，用户还没选怎么办 */
  | 'unreachable'
  /** 不是 git 仓库、没有提交等 */
  | 'error'

export interface RepoBranchCheck {
  state: RepoBranchState
  branch: string
  /** 查的是哪个远端；没有远端时为空 */
  remote?: string
  /** 全部远端，供改选 */
  remotes: string[]
  /** 本地领先 / 落后的提交数 */
  ahead?: number
  behind?: number
  /** 两边各有新提交时，各列前几条：`短提交号 标题` */
  onlyLocal?: string[]
  onlyRemote?: string[]
  /** 远端默认分支；两边都没有工作分支的子仓库从它开始 */
  defaultBranch?: string
  /** 正检出这个分支的目录 */
  checkedOutAt?: string
  /** 上次成功拉取的时间（毫秒）；没有拉取过为空 */
  fetchedAt?: number
  /** 没有联网，按上次拉取的结果判断 */
  fromLastFetch?: boolean
  /** 连不上、读不了的原因 */
  reason?: string
}

/** 主仓库在「哪些仓库按上次拉取的结果继续」里的写法；子仓库写路径 */
export const MAIN_REPO = '.'

const BLOCKING: ReadonlySet<RepoBranchState> = new Set(['update-blocked', 'diverged', 'choose-remote', 'unreachable', 'error'])

/** 要用户处理的问题。子仓库两边都没有工作分支、又找不到默认分支时也算：没有起点。 */
export const isBranchProblem = (c: RepoBranchCheck, sub: boolean): boolean => BLOCKING.has(c.state) || (sub && c.state === 'none' && c.defaultBranch === undefined)

const at = (ms: number | undefined): string => (ms === undefined ? '没有拉取过' : `上次拉取是 ${new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}`)

/** 会怎么做，一句话；done = 已经做完（项目设置里显示） */
export function branchPlanText(c: RepoBranchCheck, sub: boolean, done = false): string {
  const b = c.branch
  const r = c.remote ?? ''
  const offline = c.fromLastFetch ? `（没有联网，按上次拉取的结果；${at(c.fetchedAt)}）` : ''
  const text = ((): string => {
    switch (c.state) {
      case 'use-remote':
        return done ? `已用 ${r} 上的 ${b} 建好同名本地分支` : `${r} 上已有 ${b}：拉取下来，建好同名本地分支，直接用`
      case 'use-local':
        if (c.remotes.length === 0) return `没有远端，用本地的 ${b}`
        if (c.ahead === undefined) return `用本地的 ${b}，${r} 上没有这个分支`
        return c.ahead > 0 ? `用本地的 ${b}，比 ${r} 多 ${c.ahead} 个提交` : `用本地的 ${b}，和 ${r} 一样`
      case 'update':
        return done ? `已把本地的 ${b} 更新到 ${r} 的最新提交` : `本地的 ${b} 落后 ${c.behind ?? 0} 个提交：更新到 ${r} 的最新提交，再用`
      case 'update-blocked':
        return `本地的 ${b} 落后 ${r} ${c.behind ?? 0} 个提交，但没有更新：${c.reason ?? `它正检出在 ${c.checkedOutAt ?? '某个目录'}，而且有没提交的改动`}。处理后重试`
      case 'diverged':
        return `本地和 ${r} 上的 ${b} 各有新提交（本地多 ${c.ahead ?? 0} 个，${r} 多 ${c.behind ?? 0} 个），请先处理再重试`
      case 'none':
        if (!sub) return c.remotes.length === 0 ? `本地没有 ${b}，也没有远端：要选从哪个分支新建` : `本地和 ${r} 上都没有 ${b}：要选从哪个分支新建`
        if (c.defaultBranch !== undefined) return `本地和 ${r} 上都没有 ${b}，先不建；改动从 ${r} 的默认分支 ${c.defaultBranch} 开始`
        return c.remotes.length === 0 ? `没有 ${b}，也没有远端，不知道改动从哪里开始。请在这个仓库里建出 ${b} 再重试` : `本地和 ${r} 上都没有 ${b}，也找不到 ${r} 的默认分支`
      case 'choose-remote':
        return `有 ${c.remotes.length} 个远端，没有 origin，请选用哪个`
      case 'unreachable':
        return `连不上远端 ${r}，不知道上面有没有 ${b}（${at(c.fetchedAt)}）：${c.reason ?? ''}`
      case 'error':
        return c.reason ?? '读不了这个仓库'
    }
  })()
  return `${text}${offline}`
}
