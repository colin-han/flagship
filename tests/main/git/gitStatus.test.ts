import { describe, expect } from 'vitest'
import {
  assertRefName,
  branchVsRemote,
  compareBranches,
  findNestedRepos,
  listBranches,
  parseCommits,
  parseLeftRight,
  parseStatusV2,
  repoStatus,
  snapshotProject,
  worktreeStatus,
  type GitDeps,
  type GitRun
} from '../../../src/main/git/gitStatus'
import { both, it } from '../../helpers/realGit'

const STATUS = [
  '# branch.oid 0123456789abcdef',
  '# branch.head task/x',
  '# branch.upstream origin/task/x',
  '# branch.ab +1 -0',
  '1 M. N... 100644 100644 100644 aaa bbb staged.ts',
  '1 .M N... 100644 100644 100644 aaa bbb mod file.ts',
  '1 MM N... 100644 100644 100644 aaa bbb both.ts',
  '2 R. N... 100644 100644 100644 aaa bbb R100 new.ts\told.ts',
  'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
  '? untracked.ts',
  '! ignored.ts'
].join('\n')

describe('parseStatusV2', () => {
  it('解析分支、sha 与各类计数', () => {
    const p = parseStatusV2(STATUS)
    expect(p.branch).toBe('task/x')
    expect(p.sha).toBe('0123456')
    expect(p.counts).toEqual({ staged: 3, modified: 2, untracked: 1, conflicted: 1 })
    expect(p.files.map((f) => f.path)).toEqual(['staged.ts', 'mod file.ts', 'both.ts', 'new.ts', 'conflict.ts', 'untracked.ts'])
    expect(p.files[0].status).toBe('M ')
    expect(p.files[4].status).toBe('UU')
  })
  it('detached 时 branch 为 null；初始仓库没有 sha', () => {
    expect(parseStatusV2('# branch.oid abcdef1234\n# branch.head (detached)\n').branch).toBeNull()
    expect(parseStatusV2('# branch.oid (initial)\n# branch.head main\n').sha).toBeUndefined()
  })
  it('干净工作区计数全 0', () => {
    expect(parseStatusV2('# branch.head main\n').counts).toEqual({ staged: 0, modified: 0, untracked: 0, conflicted: 0 })
  })
})

describe('parseLeftRight / parseCommits', () => {
  it('rev-list 输出', () => {
    expect(parseLeftRight('3\t5\n')).toEqual({ left: 3, right: 5 })
    expect(() => parseLeftRight('oops')).toThrow('无法解析')
  })
  it('提交列表：合并提交与时间', () => {
    const c = parseCommits('abc1234\tp1 p2\tMerge x\t1700000000\ndef5678\tp1\tfeat: y\t1700000100\n')
    expect(c[0]).toMatchObject({ sha: 'abc1234', subject: 'Merge x', merge: true, time: 1700000000 })
    expect(c[1].merge).toBeUndefined()
  })
})

describe('assertRefName', () => {
  it('拒绝以 - 开头、空白与空名', () => {
    for (const bad of ['', '--upload-pack=x', 'a b', '-x']) expect(() => assertRefName(bad)).toThrow('非法')
    expect(() => assertRefName('feature/x-1')).not.toThrow()
  })
})

type Handler = (cwd: string, args: string[]) => string | undefined
function deps(handler: Handler, dirs: Record<string, string[]> = {}, existing: string[] = [], mtimes: Record<string, number> = {}): GitDeps & { calls: string[] } {
  const calls: string[] = []
  const run: GitRun = async (cwd, args) => {
    calls.push(`${cwd}: ${args.join(' ')}`)
    const r = handler(cwd, args)
    if (r === undefined) throw new Error(`fail: ${args.join(' ')}`)
    return r
  }
  return {
    run,
    calls,
    fs: {
      subdirs: async (d) => dirs[d] ?? [],
      exists: async (p) => existing.includes(p),
      mtimeMs: async (p) => mtimes[p]
    }
  }
}

describe('repoStatus', () => {
  const handler: Handler = (_c, a) => {
    if (a[0] === 'status') return STATUS
    if (a[0] === 'rev-parse') return 'abc\n'
    if (a[0] === 'rev-list') return '2\t4\n'
    if (a[0] === 'log') return 'abc1234\tp\tlast commit\t1700000000\n'
    return undefined
  }
  both('相对主工作分支 ahead=right behind=left，含最近提交', async () => {
    const s = await repoStatus('/w', 'develop', deps(handler))
    expect(s.vsMain).toEqual({ ahead: 4, behind: 2 })
    expect(s.last?.subject).toBe('last commit')
    expect(s.error).toBeUndefined()
  })
  it('对方分支不存在：标注 missing', async () => {
    const s = await repoStatus('/w', 'develop', deps((c, a) => (a[0] === 'rev-parse' ? undefined : handler(c, a))))
    expect(s.vsMain).toEqual({ ahead: 0, behind: 0, missing: true })
  })
  it('git status 失败（含超时）只影响该项，返回 error', async () => {
    const s = await repoStatus('/w', 'develop', deps((c, a) => (a[0] === 'status' ? undefined : handler(c, a))))
    expect(s.error).toContain('fail')
    expect(s.counts.modified).toBe(0)
  })
})

describe('findNestedRepos / worktreeStatus', () => {
  const dirs = { '/w': ['backend', 'docs', 'node_modules', '.hidden'], '/w/backend': ['elm-backend', 'misc'], '/w/backend/elm-backend': ['deep'], '/w/docs': [] }
  const existing = ['/w/backend/elm-backend/.git', '/w/node_modules/.git']
  it('深度 ≤ 2、含 .git 的子目录；跳过 node_modules 与隐藏目录；找到后不再向下', async () => {
    expect(await findNestedRepos('/w', deps(() => '', dirs, existing))).toEqual(['backend/elm-backend'])
    expect(await findNestedRepos('/w', deps(() => '', { '/w': ['a'], '/w/a': ['b'], '/w/a/b': ['c'] }, ['/w/a/b/c/.git']))).toEqual([])
  })
  it('worktreeStatus 汇总根仓库与子仓库，子仓库没有主工作分支时标注', async () => {
    const d = deps(
      (c, a) => {
        if (a[0] === 'status') return '# branch.head develop\n'
        if (a[0] === 'rev-parse') return c.includes('elm-backend') ? undefined : 'x\n'
        if (a[0] === 'rev-list') return '0\t1\n'
        return ''
      },
      dirs,
      existing
    )
    const w = await worktreeStatus('/w', 'develop', d)
    expect(w.vsMain).toEqual({ ahead: 1, behind: 0 })
    expect(w.nested).toHaveLength(1)
    expect(w.nested[0]).toMatchObject({ rel: 'backend/elm-backend', vsMain: { missing: true } })
  })
})

describe('branchVsRemote（上游回退规则）', () => {
  it('有 @{upstream} 时用它，并读取 FETCH_HEAD 时间', async () => {
    const d = deps(
      (_c, a) => {
        if (a.includes('develop@{upstream}')) return 'origin/develop\n'
        if (a[0] === 'rev-list') return '1\t3\n'
        if (a.includes('--git-common-dir')) return '/r/.git\n'
        return undefined
      },
      {},
      [],
      { '/r/.git/FETCH_HEAD': 12345 }
    )
    expect(await branchVsRemote('/r', 'develop', d)).toEqual({ remoteRef: 'origin/develop', ahead: 3, behind: 1, fetchedAt: 12345 })
  })
  it('没有上游时回退 origin/<branch>', async () => {
    const d = deps((_c, a) => {
      if (a.includes('develop@{upstream}')) return undefined
      if (a.includes('refs/remotes/origin/develop^{commit}')) return 'sha\n'
      if (a[0] === 'rev-list') return '0\t2\n'
      return undefined
    })
    const r = await branchVsRemote('/r', 'develop', d)
    expect(r).toMatchObject({ remoteRef: 'origin/develop', ahead: 2, behind: 0 })
    expect(r.fetchedAt).toBeUndefined()
  })
  it('都没有：无远端；出错：只返回 error', async () => {
    expect(await branchVsRemote('/r', 'develop', deps(() => undefined))).toEqual({ ahead: 0, behind: 0, noRemote: true })
    const r = await branchVsRemote('/r', '--bad', deps(() => ''))
    expect(r.error).toContain('非法')
  })
})

describe('compareBranches / listBranches', () => {
  it('ahead / behind 与各自独有的提交', async () => {
    const d = deps((_c, a) => {
      if (a[0] === 'rev-list') return '2\t1\n'
      if (a.includes('main..develop')) return 'a1\tp\tx\t1\na2\tp q\tMerge\t2\n'
      if (a.includes('develop..main')) return 'b1\tp\ty\t3\n'
      return undefined
    })
    const r = await compareBranches('/r', 'develop', 'main', d)
    expect(r).toMatchObject({ ahead: 2, behind: 1 })
    expect(r.onlyA.map((c) => c.sha)).toEqual(['a1', 'a2'])
    expect(r.onlyA[1].merge).toBe(true)
    expect(r.onlyB).toHaveLength(1)
    expect(d.calls.some((c) => c.includes('-n50'))).toBe(true)
  })
  it('分支列表去掉 origin/HEAD', async () => {
    expect(await listBranches('/r', deps(() => 'main\ndevelop\norigin/HEAD\norigin/main\n'))).toEqual(['main', 'develop', 'origin/main'])
  })
})

describe('snapshotProject', () => {
  it('同一目录只采集一次；各部分错误互相隔离', async () => {
    const d = deps((_c, a) => {
      if (a[0] === 'status') return '# branch.head develop\n'
      if (a[0] === 'rev-parse') return a.includes('--git-common-dir') ? '/r/.git\n' : 'x\n'
      if (a[0] === 'rev-list') return '0\t0\n'
      if (a[0] === 'log') return ''
      return undefined
    })
    const snap = await snapshotProject(
      {
        repoPath: '/r',
        mainBranch: 'develop',
        releaseBranch: 'main',
        sessions: [
          { session: 'p-a', role: 'a', cwdKind: 'worktree', cwd: '/w1' },
          { session: 'p-b', role: 'b', cwdKind: 'worktree', cwd: '/w1' },
          { session: 'p-r', role: 'reviewer', cwdKind: 'integration', cwd: '/r' },
          { session: 'p-x', role: 'x', cwdKind: 'worktree', cwd: '' }
        ],
        now: 7
      },
      d
    )
    expect(snap.at).toBe(7)
    expect(snap.sessions.map((s) => s.session)).toEqual(['p-a', 'p-b', 'p-r'])
    expect(d.calls.filter((c) => c.startsWith('/w1: status')).length).toBe(1)
    expect(snap.vsRelease).toMatchObject({ branch: 'main', diff: { ahead: 0, behind: 0 } })
  })
  it('发布分支不存在时只影响该项', async () => {
    const d = deps((_c, a) => (a[0] === 'rev-parse' && a.some((x) => x.startsWith('main')) ? undefined : a[0] === 'status' ? '# branch.head develop\n' : a[0] === 'rev-list' ? '0\t0\n' : ''))
    const snap = await snapshotProject({ repoPath: '/r', mainBranch: 'develop', releaseBranch: 'main', sessions: [] }, d)
    expect(snap.vsRelease?.diff).toEqual({ ahead: 0, behind: 0, missing: true })
  })
})

describe('snapshotProject：release branch 留空', () => {
  const h = (_c: string, a: string[]): string => (a[0] === 'status' ? '# branch.head develop\n' : a[0] === 'rev-list' ? '0\t0\n' : '')
  it('未设置 / 与主工作分支相同：不比较，快照没有 vsRelease', async () => {
    for (const releaseBranch of [undefined, '', '  ', 'develop']) {
      const d = deps(h)
      const snap = await snapshotProject({ repoPath: '/r', mainBranch: 'develop', releaseBranch, sessions: [] }, d)
      expect(snap.vsRelease).toBeUndefined()
      expect(d.calls.some((c) => c.includes('--count develop...develop'))).toBe(false)
    }
  })
})

describe('snapshotProject：worktree 状态缓存 (TK-81)', () => {
  const h = (_c: string, a: string[]): string => (a[0] === 'status' ? '# branch.head develop\n' : a[0] === 'rev-list' ? '0\t0\n' : '')
  const input = (now: number, cacheMs?: number): Parameters<typeof snapshotProject>[0] => ({
    repoPath: '/cache-r',
    mainBranch: 'develop',
    sessions: [{ session: 'p-a', role: 'a', cwdKind: 'worktree', cwd: '/cache-w1' }],
    now,
    cacheMs
  })
  const statusCalls = (d: { calls: string[] }): number => d.calls.filter((c) => c.startsWith('/cache-w1: status')).length

  it('缓存期内的连续快照共用一次采集；过期后重新采集；不设 cacheMs 时不缓存', async () => {
    const d = deps(h)
    await snapshotProject(input(1000, 5000), d)
    await snapshotProject(input(3000, 5000), d)
    expect(statusCalls(d)).toBe(1)
    await snapshotProject(input(7000, 5000), d)
    expect(statusCalls(d)).toBe(2)
    await snapshotProject(input(7001), d)
    await snapshotProject(input(7002), d)
    expect(statusCalls(d)).toBe(4)
  })
})

describe('snapshotProject：引用没动就不重复算差异与最近提交 (TK-577)', () => {
  const setup = () => {
    const state = { head: 'h1'.repeat(20), main: 'm1'.repeat(20), release: 'r1'.repeat(20), dirty: '' }
    const calls: string[] = []
    const d: GitDeps = {
      fs: { subdirs: () => Promise.resolve([]), exists: () => Promise.resolve(false), mtimeMs: () => Promise.resolve(undefined) },
      run: async (cwd, a) => {
        calls.push(`${cwd} ${a.join(' ')}`)
        if (a[0] === 'status') return `# branch.oid ${state.head}\n# branch.head task\n${state.dirty}`
        if (a[0] === 'rev-parse' && a.includes('develop^{commit}')) return `${state.main}\n`
        if (a[0] === 'rev-parse' && a.includes('main^{commit}')) return `${state.release}\n`
        if (a[0] === 'rev-list') return '1\t2\n'
        if (a[0] === 'log') return 'abc\t\t提交\t1\n'
        throw new Error('no upstream')
      }
    }
    const snap = () =>
      snapshotProject({ repoPath: '/r', mainBranch: 'develop', releaseBranch: 'main', sessions: ['w1', 'w2'].map((w) => ({ session: w, role: w, cwdKind: 'worktree' as const, cwd: `/r/${w}` })) }, d)
    const count = (sub: string): number => calls.filter((c) => c.split(' ')[1] === sub).length
    return { state, calls, snap, count }
  }

  it('第二次快照只查工作区状态和引用；结果与第一次一致', async () => {
    const { calls, snap, count } = setup()
    const first = await snap()
    expect(count('rev-list')).toBe(3)
    calls.length = 0
    const second = await snap()
    expect(count('rev-list')).toBe(0)
    expect(count('log')).toBe(0)
    expect(count('status')).toBe(2)
    expect(second.sessions).toEqual(first.sessions)
    expect(second.vsRelease).toEqual(first.vsRelease)
  })

  it('工作区改动每次都读最新；主工作分支或 HEAD 一动立即重算', async () => {
    const { state, calls, snap, count } = setup()
    await snap()
    state.dirty = '? new.txt\n'
    expect((await snap()).sessions[0]?.status.counts.untracked).toBe(1)
    state.main = 'm2'.repeat(20)
    calls.length = 0
    await snap()
    expect(count('rev-list')).toBe(3)
    state.head = 'h2'.repeat(20)
    calls.length = 0
    await snap()
    expect(count('rev-list')).toBe(2)
    expect(count('log')).toBe(2)
  })
})
