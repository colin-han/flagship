/** 合入后推送工作分支（docs/requirements/multi-repo.md §3.8）的结果，推给界面。 */

/** held：它自己能推，但别的仓库不能推，所以没有推 */
export type RepoPushState = 'pushed' | 'current' | 'skipped' | 'held' | 'failed'

export interface RepoPush {
  /** 子仓库的路径；没有 = 主仓库 */
  path?: string
  state: RepoPushState
  detail?: string
}

export interface BranchPushResult {
  at: number
  branch: string
  repos: RepoPush[]
}

export interface BranchPushView {
  enabled: boolean
  running: boolean
  /** 还没开始推的原因 */
  waiting?: string
  last?: BranchPushResult
}

export const PUSH_STATE_LABEL: Record<RepoPushState, string> = { pushed: '已推送', current: '不用推', skipped: '跳过', held: '没有推', failed: '失败' }

export const pushRepoName = (r: Pick<RepoPush, 'path'>): string => (r.path === undefined ? '主仓库' : `子仓库 ${r.path}`)

export const pushFailed = (r: BranchPushResult | undefined): boolean => r?.repos.some((x) => x.state === 'failed') ?? false

const names = (list: readonly RepoPush[]): string => list.map(pushRepoName).join('、')

/** 没有全部推上去时给用户的说明；都没问题返回 undefined。 */
export function pushProblemText(r: BranchPushResult): string | undefined {
  const failed = r.repos.filter((x) => x.state === 'failed')
  if (failed.length === 0) return undefined
  const pushed = r.repos.filter((x) => x.state === 'pushed')
  const held = r.repos.filter((x) => x.state === 'held')
  return [
    `工作分支 ${r.branch} ${pushed.length > 0 ? '只推送了一部分' : '没有推送'}，已合入的结果不受影响。`,
    ...failed.map((x) => `- ${pushRepoName(x)}：${x.detail ?? '失败'}`),
    ...(pushed.length > 0 ? [`- 已推送：${names(pushed)}`] : []),
    ...(held.length > 0 ? [`- 一起没有推：${names(held)}`] : [])
  ].join('\n')
}

export const pushedText = (r: BranchPushResult): string | undefined => {
  const pushed = r.repos.filter((x) => x.state === 'pushed')
  return pushed.length > 0 ? `已推送工作分支 ${r.branch}：${names(pushed)}` : undefined
}
