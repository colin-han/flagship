import { describe, expect, it } from 'vitest'
import { PatrolService, type PatrolServiceHost } from '../../../src/main/controller/patrol'
import type { GitDeps } from '../../../src/main/git/gitStatus'

const ROOT = '/repo'
const SUB = '/repo/backend/elm-backend'

type RepoState = { branches: Record<string, 'merged' | 'unmerged'>; commitAt?: Record<string, number>; commits?: Record<string, 'merged' | 'unmerged'> }

/** 内存里的假 git：按 cwd 区分仓库；merge-base 对未合入分支以退出码 1 失败。 */
/** registered：登记的子仓库（dir 缺省 = 找不到共用仓库）；'throw' = 查询出错 */
function setup(repos: Record<string, RepoState>, registered?: Array<{ path: string; dir?: string }> | 'throw') {
  const git = async (cwd: string, args: string[]): Promise<string> => {
    const repo = repos[cwd]
    if (!repo) throw new Error(`not a repo: ${cwd}`)
    if (args[0] === 'rev-parse') {
      const b = args[3].replace('refs/heads/', '')
      if (!(b in repo.branches)) throw Object.assign(new Error('no branch'), { code: 1 })
      return ''
    }
    if (args[0] === 'cat-file') {
      const c = args[2].replace('^{commit}', '')
      if (!repo.commits || !(c in repo.commits)) throw Object.assign(new Error('no commit'), { code: 128 })
      return ''
    }
    if (args[0] === 'merge-base') {
      if (repo.commits && args[2] in repo.commits) {
        if (repo.commits[args[2]] === 'merged') return ''
        throw Object.assign(new Error('not ancestor'), { code: 1 })
      }
      if (repo.branches[args[2]] === 'merged') return ''
      throw Object.assign(new Error('not ancestor'), { code: 1 })
    }
    if (args[0] === 'log') {
      const b = args[3].split('..')[1]
      const t = repo.commitAt?.[b]
      if (t === undefined) return ''
      return `${Math.floor(t / 1000)}\n`
    }
    throw new Error(`unexpected git ${args.join(' ')}`)
  }
  // 假 fs：根仓库下有 backend/elm-backend 子仓库（带 .git）
  const dirs: Record<string, string[]> = { [ROOT]: ['backend', 'docs'], [`${ROOT}/backend`]: ['elm-backend'] }
  const gitDeps: GitDeps = {
    run: () => Promise.reject(new Error('unused')),
    fs: {
      subdirs: async (d) => (Object.keys(repos).length > 1 ? (dirs[d] ?? []) : []),
      exists: async (p) => p === `${SUB}/.git`,
      mtimeMs: async () => undefined
    }
  }
  const host = {
    // 主工作目录（嵌套子仓库到这里的工作区里找，本机看板 TK-48）：这里的假项目两个目录是同一个
    contexts: new Map([['p', { cfg: { repoPath: ROOT, mainBranch: 'main', ...(registered ? { subRepos: registered === 'throw' ? [{ path: 'libs/core' }] : registered.map((r) => ({ path: r.path })) } : {}) },
      subRepos: { repoDirs: () => (registered === 'throw' || !registered ? Promise.reject(new Error('boom')) : Promise.resolve(registered.map((r) => ({ ...r, branch: 'main' })))) }, integrationLocation: () => Promise.resolve({ dir: ROOT, branch: 'main', checkedOut: true, exists: true }) }]]),
    deps: { update: { git }, gitDeps },
    watchdog: {}
  } as unknown as PatrolServiceHost
  return new PatrolService(host)
}

describe('PatrolService.branchMerged（TK-166：多仓库项目）', () => {
  it('根仓库分支没有提交（已是祖先）、子仓库分支没合入 → false（不能判为已合入）', async () => {
    const p = setup({ [ROOT]: { branches: { 'task/TK-1': 'merged' } }, [SUB]: { branches: { 'task/TK-1': 'unmerged' } } })
    expect(await p.branchMerged('p', 'task/TK-1')).toBe(false)
  })

  it('子仓库也合入后 → true', async () => {
    const p = setup({ [ROOT]: { branches: { 'task/TK-1': 'merged' } }, [SUB]: { branches: { 'task/TK-1': 'merged' } } })
    expect(await p.branchMerged('p', 'task/TK-1')).toBe(true)
  })

  it('只在子仓库有该分支：看子仓库；所有仓库都没有该分支 → undefined', async () => {
    const onlySub = setup({ [ROOT]: { branches: {} }, [SUB]: { branches: { 'task/TK-1': 'merged' } } })
    expect(await onlySub.branchMerged('p', 'task/TK-1')).toBe(true)
    const none = setup({ [ROOT]: { branches: {} }, [SUB]: { branches: {} } })
    expect(await none.branchMerged('p', 'task/TK-1')).toBeUndefined()
  })

  it('单仓库项目行为不变：已合入 true、未合入 false、分支不存在 undefined', async () => {
    const single = (state: RepoState['branches']) => setup({ [ROOT]: { branches: state } })
    expect(await single({ 'task/TK-1': 'merged' }).branchMerged('p', 'task/TK-1')).toBe(true)
    expect(await single({ 'task/TK-1': 'unmerged' }).branchMerged('p', 'task/TK-1')).toBe(false)
    expect(await single({}).branchMerged('p', 'task/TK-1')).toBeUndefined()
  })

  it('未知项目 → undefined', async () => {
    expect(await setup({ [ROOT]: { branches: {} } }).branchMerged('nope', 'task/TK-1')).toBeUndefined()
  })
})

describe('PatrolService.branchCommitAt（TK-166）', () => {
  it('取根仓库与子仓库中最晚的提交时间；只在一处有提交也能取到；都没有 → undefined', async () => {
    const both = setup({ [ROOT]: { branches: { b: 'merged' }, commitAt: { b: 1_000_000 } }, [SUB]: { branches: { b: 'unmerged' }, commitAt: { b: 5_000_000 } } })
    expect(await both.branchCommitAt('p', 'b')).toBe(5_000_000)
    const onlySub = setup({ [ROOT]: { branches: { b: 'merged' } }, [SUB]: { branches: { b: 'unmerged' }, commitAt: { b: 3_000_000 } } })
    expect(await onlySub.branchCommitAt('p', 'b')).toBe(3_000_000)
    const none = setup({ [ROOT]: { branches: { b: 'merged' } }, [SUB]: { branches: { b: 'unmerged' } } })
    expect(await none.branchCommitAt('p', 'b')).toBeUndefined()
  })
})

describe('PatrolService.branchExists / commitMerged（TK-202）', () => {
  it('branchExists：任一仓库有该分支即 true，都没有 false，未知项目 false', async () => {
    const p = setup({ [ROOT]: { branches: {} }, [SUB]: { branches: { 'task/TK-1-item': 'merged' } } })
    expect(await p.branchExists('p', 'task/TK-1-item')).toBe(true)
    expect(await p.branchExists('p', 'task/TK-2-item')).toBe(false)
    expect(await p.branchExists('nope', 'task/TK-1-item')).toBe(false)
  })

  it('commitMerged：提交在主分支里 true；存在但不在 false；仓库里没有这个提交 undefined', async () => {
    const p = setup({ [ROOT]: { branches: {}, commits: { aaa: 'merged', bbb: 'unmerged' } } })
    expect(await p.commitMerged('p', 'aaa')).toBe(true)
    expect(await p.commitMerged('p', 'bbb')).toBe(false)
    expect(await p.commitMerged('p', 'ccc')).toBeUndefined()
    expect(await p.commitMerged('nope', 'aaa')).toBeUndefined()
  })
})

describe('登记了子仓库的项目（TK-667）', () => {
  /** 子仓库没挂在主工作目录里，工作分支与主仓库不同名 */
  const patrol = (state: 'merged' | 'unmerged'): PatrolService => {
    const calls: Record<string, string> = {}
    const git = async (cwd: string, args: string[]): Promise<string> => {
      if (args[0] === 'rev-parse') {
        if (cwd === ROOT) throw Object.assign(new Error('no branch'), { code: 1 })
        return ''
      }
      if (args[0] === 'merge-base') {
        calls[cwd] = args[3] as string
        if (args[3] !== 'release' || state === 'unmerged') throw Object.assign(new Error('not ancestor'), { code: 1 })
        return ''
      }
      throw new Error(`unexpected git ${args.join(' ')}`)
    }
    const host = {
      contexts: new Map([['p', { cfg: { repoPath: ROOT, mainBranch: 'main', subRepos: [{ path: 'libs/web', branch: 'release' }] }, integrationLocation: () => Promise.resolve({ dir: ROOT, branch: 'main', checkedOut: true, exists: true }), subRepos: { repoDirs: async () => [{ path: 'libs/web', dir: '/elsewhere/web', branch: 'release' }] } }]]),
      deps: { update: { git }, gitDeps: { run: () => Promise.reject(new Error('unused')), fs: { subdirs: async () => [], exists: async () => false, mtimeMs: async () => undefined } } },
      watchdog: {}
    } as unknown as PatrolServiceHost
    return new PatrolService(host)
  }

  it('按各子仓库自己的工作分支核对', async () => {
    expect(await patrol('unmerged').branchMerged('p', 'task/TK-1')).toBe(false)
    expect(await patrol('merged').branchMerged('p', 'task/TK-1')).toBe(true)
  })
})

describe('PatrolService：登记的子仓库查不了时（TK-689）', () => {
  const root: RepoState = { branches: { 'task/TK-1': 'merged', 'task/TK-2': 'unmerged' }, commits: { c1: 'merged', c2: 'unmerged' }, commitAt: { 'task/TK-2': 1_000_000 } }
  const unqueryable = { '查询出错': 'throw' as const, '找不到共用仓库': [{ path: 'libs/core' }] }

  for (const [name, registered] of Object.entries(unqueryable)) {
    it(`${name}：branchMerged 不确定；明确没合入的仍是 false`, async () => {
      const p = setup({ [ROOT]: root }, registered)
      expect(await p.branchMerged('p', 'task/TK-1')).toBeUndefined()
      expect(await p.branchMerged('p', 'task/TK-2')).toBe(false)
    })

    it(`${name}：commitMerged 已确认的仍是 true，否则不确定`, async () => {
      const p = setup({ [ROOT]: root }, registered)
      expect(await p.commitMerged('p', 'c1')).toBe(true)
      expect(await p.commitMerged('p', 'c2')).toBeUndefined()
    })

    it(`${name}：branchCommitAt 抛错（漏查时不能说没有新提交）`, async () => {
      await expect(setup({ [ROOT]: root }, registered).branchCommitAt('p', 'task/TK-2')).rejects.toThrow('子仓库')
    })
  }

  it('子仓库里判断不了（工作分支不存在）也是不确定', async () => {
    const dir = '/elsewhere/core'
    const p = setup({ [ROOT]: root, [dir]: { branches: {} } }, [{ path: 'libs/core', dir }])
    expect(await p.branchMerged('p', 'task/TK-1')).toBe(true)
    const broken = setup({ [ROOT]: root }, [{ path: 'libs/core', dir }])
    expect(await broken.branchMerged('p', 'task/TK-1')).toBeUndefined()
  })

  it('没登记子仓库的项目不变', async () => {
    const p = setup({ [ROOT]: root })
    expect(await p.branchMerged('p', 'task/TK-1')).toBe(true)
    expect(await p.commitMerged('p', 'c2')).toBe(false)
    expect(await p.branchCommitAt('p', 'task/TK-2')).toBe(1_000_000)
  })
})
