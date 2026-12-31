import type { LandingDeps, LandingGroup, LandingResult } from './reviewLanding'
import { checkoutBlock, worktreeBranches } from './reviewLanding'

/**
 * 子仓库的工作分支前进到检查过的提交（docs/requirements/multi-repo.md §3）。
 * 做到哪一步只看各仓库分支现在的位置，不另外记：中途退出后据此接着做，或判断还没开始。
 */
export interface RepoTarget {
  path: string
  /** 子仓库的本体里能查到分支的一个目录 */
  dir: string
  /** 工作分支 */
  branch: string
  /** 检查时工作分支的提交；没有 = 那时还没有这个分支，合入时建出来 */
  from?: string
  /** 检查过的提交 */
  to: string
}

/** landed：已经合入；ready：还能直接前进；moved：检查之后被别的提交推进过 */
export type TargetState = 'landed' | 'ready' | 'moved' | 'unknown'

const refOf = (t: RepoTarget): string => `refs/heads/${t.branch}`

async function tipOf(deps: Pick<LandingDeps, 'git'>, t: RepoTarget): Promise<string | undefined> {
  const r = await deps.git(t.dir, ['rev-parse', '--verify', '--quiet', `${refOf(t)}^{commit}`])
  return r.code === 0 ? r.stdout.trim() : undefined
}

export async function targetState(deps: Pick<LandingDeps, 'git'>, t: RepoTarget): Promise<TargetState> {
  // 目录读不了时不能当成「分支还没建」
  if ((await deps.git(t.dir, ['rev-parse', '--git-dir'])).code !== 0) return 'unknown'
  const tip = await tipOf(deps, t)
  if (tip === t.to) return 'landed'
  if (tip === t.from) return 'ready'
  if (tip === undefined) return 'moved'
  const r = await deps.git(t.dir, ['merge-base', '--is-ancestor', t.to, tip])
  return r.code === 0 ? 'landed' : r.code === 1 ? 'moved' : 'unknown'
}

/** onStart：第一个分支前进之前调用 */
export function subRepoLanding(deps: LandingDeps, targets: readonly RepoTarget[], onStart: () => void): LandingGroup {
  const checkedOutIn = async (t: RepoTarget): Promise<string | undefined> => (await worktreeBranches(deps, t.dir)).find((w) => w.branch === t.branch)?.dir
  const blocked = (t: RepoTarget, detail: string): LandingResult => ({ kind: 'blocked', block: 'dirty', detail: `子仓库 ${t.path}：${detail}` })
  /** 还没合入的；有不能前进的返回结果 */
  const pending = async (): Promise<RepoTarget[] | LandingResult> => {
    const left: RepoTarget[] = []
    for (const t of targets) {
      const s = await targetState(deps, t)
      if (s === 'unknown') return blocked(t, `读不了 ${t.dir}`)
      if (s === 'moved') return { kind: 'stale', main: (await tipOf(deps, t)) ?? '', files: [] }
      if (s === 'ready') left.push(t)
    }
    return left
  }
  return {
    check: async () => {
      const left = await pending()
      if (!Array.isArray(left)) return left
      for (const t of left) {
        const dir = t.from === undefined ? undefined : await checkedOutIn(t)
        const why = dir === undefined || t.from === undefined ? undefined : await checkoutBlock(deps, dir, t.from, t.to)
        if (why !== undefined) return blocked(t, why)
      }
      return undefined
    },
    move: async () => {
      const left = await pending()
      if (!Array.isArray(left)) return left
      if (left.length > 0) onStart()
      for (const t of left) {
        // 用户自己在仓库目录里检出着它的，连工作区一起前进
        const dir = t.from === undefined ? undefined : await checkedOutIn(t)
        // 旧值全 0 = 必须还不存在
        const r = dir === undefined ? await deps.git(t.dir, ['update-ref', refOf(t), t.to, t.from ?? '0'.repeat(t.to.length)]) : await deps.git(dir, ['merge', '--ff-only', t.to])
        const now = await targetState(deps, t)
        if (now === 'landed') continue
        if (now === 'moved') return { kind: 'stale', main: (await tipOf(deps, t)) ?? '', files: [] }
        return blocked(t, `工作分支 ${t.branch} 没能前进：${(r.stderr.trim() || r.stdout.trim()).split('\n').slice(0, 5).join('\n')}`)
      }
      return undefined
    }
  }
}
