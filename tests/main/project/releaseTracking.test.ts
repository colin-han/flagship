import { describe, expect, it } from 'vitest'
import type { Task } from '../../../src/shared/types'
import type { GitDeps } from '../../../src/main/git/gitStatus'
import { backfillMergeCommit, checkReleases, commitOf, isInRelease } from '../../../src/main/project/releaseTracking'

const fsStub = { subdirs: () => Promise.resolve([]), exists: () => Promise.resolve(false), mtimeMs: () => Promise.resolve(undefined) }
const deps = (h: (args: string[]) => string | undefined): GitDeps & { calls: string[] } => {
  const calls: string[] = []
  return {
    calls,
    fs: fsStub,
    run: async (_cwd, args) => {
      calls.push(args.join(' '))
      const r = h(args)
      if (r === undefined) throw new Error('git failed')
      return r
    }
  }
}
const task = (id: string, o: Partial<Task> = {}): Task => ({ id, title: id, status: 'merged', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', branch: `task/${id}`, ...o }) as Task

describe('commitOf / isInRelease', () => {
  it('commitOf 取引用指向的提交；失败返回 undefined', async () => {
    expect(await commitOf('/r', 'develop', deps(() => 'abc\n'))).toBe('abc')
    expect(await commitOf('/r', 'develop', deps(() => undefined))).toBeUndefined()
    expect(await commitOf('/r', '--bad', deps(() => 'x'))).toBeUndefined()
  })
  it('rev-list 计数为 0 = 已在发布分支中；非 0 = 否；出错 = 未知', async () => {
    expect(await isInRelease('/r', 'c1', 'main', deps(() => '0\n'))).toBe(true)
    expect(await isInRelease('/r', 'c1', 'main', deps(() => '3\n'))).toBe(false)
    expect(await isInRelease('/r', 'c1', 'main', deps(() => undefined))).toBeUndefined()
    expect(await isInRelease('/r', 'c1', 'main', deps(() => 'oops'))).toBeUndefined()
  })
})

describe('backfillMergeCommit', () => {
  it('优先主工作分支上的合并提交', async () => {
    const d = deps((a) => (a[0] === 'log' ? 'mergesha\n' : undefined))
    expect(await backfillMergeCommit('/r', 'develop', task('TK-1'), d)).toEqual({ mergeCommit: 'mergesha' })
    expect(d.calls[0]).toContain("--grep=Merge branch 'task/TK-1'")
  })
  it('没有合并提交但分支引用还在：用分支顶端提交', async () => {
    const d = deps((a) => (a[0] === 'log' ? '' : a[0] === 'rev-parse' ? 'tipsha\n' : undefined))
    expect(await backfillMergeCommit('/r', 'develop', task('TK-1'), d)).toEqual({ mergeCommit: 'tipsha' })
  })
  it('都没有（或任务没有分支）：无法判定', async () => {
    expect(await backfillMergeCommit('/r', 'develop', task('TK-1'), deps(() => ''.length ? '' : undefined))).toEqual({ unknown: true })
    expect(await backfillMergeCommit('/r', 'develop', { branch: undefined }, deps(() => 'x'))).toEqual({ unknown: true })
  })
})

describe('checkReleases', () => {
  const fakeBoard = () => {
    const info: Record<string, unknown> = {}
    const released: string[][] = []
    return {
      info,
      released,
      board: {
        recordMergeInfo: (id: string, i: unknown) => ((info[id] = i), Promise.resolve()),
        markReleased: (ids: string[], _a: string, rb: string, sha: string) => (released.push([...ids, rb, sha]), Promise.resolve(ids))
      }
    }
  }
  // 发布分支包含 c1、c3；不包含 c2
  const h = (args: string[]): string | undefined => {
    if (args[0] === 'rev-list') return args[2].endsWith('..c2') ? '2\n' : '0\n'
    if (args[0] === 'rev-parse') return 'f00dfeed1234\n'
    return undefined
  }
  it('已进入发布分支的 merged 任务批量迁移，其余保留；非 merged 不检查', async () => {
    const { board, released } = fakeBoard()
    const r = await checkReleases({
      repo: '/r',
      mainBranch: 'develop',
      releaseBranch: 'main',
      tasks: [task('TK-1', { mergeCommit: 'c1' }), task('TK-2', { mergeCommit: 'c2' }), task('TK-3', { mergeCommit: 'c3' }), task('TK-4', { status: 'in_progress', mergeCommit: 'c4' })],
      board,
      deps: deps(h)
    })
    expect(r).toEqual(['TK-1', 'TK-3'])
    expect(released).toEqual([['TK-1', 'TK-3', 'main', 'f00dfee']])
  })
  it('主任务没合回时，已合入它分支的子任务不算已发布，也不去查；合回并发布后一起标记', async () => {
    const main = (status: Task['status']): Task => task('TK-1', { status, main: { tentative: false }, ...(status === 'merged' ? { mergeCommit: 'c1' } : {}) })
    const sub = task('TK-3', { parentId: 'TK-1', mergeCommit: 'c3' })
    const run = async (m: Task): Promise<[string[], string[]]> => {
      const d = deps(h)
      return [await checkReleases({ repo: '/r', mainBranch: 'develop', releaseBranch: 'main', tasks: [m, sub], board: fakeBoard().board, deps: d }), d.calls]
    }
    expect(await run(main('todo'))).toEqual([[], []])
    expect((await run(main('merged')))[0]).toEqual(['TK-1', 'TK-3'])
  })
  it('缺 mergeCommit 的先回填再判定；回填不到的标记无法判定并跳过；已标记过的不再回填', async () => {
    const { board, info, released } = fakeBoard()
    const d = deps((a) => (a[0] === 'log' ? (a.some((x) => x.includes('TK-1')) ? 'm1\n' : '') : h(a)))
    const r = await checkReleases({
      repo: '/r',
      mainBranch: 'develop',
      releaseBranch: 'main',
      tasks: [task('TK-1'), task('TK-2', { branch: undefined }), task('TK-3', { mergeUnknown: true })],
      board,
      deps: d
    })
    expect(info).toEqual({ 'TK-1': { mergeCommit: 'm1' }, 'TK-2': { unknown: true } })
    expect(r).toEqual(['TK-1'])
    expect(released[0]).toEqual(['TK-1', 'main', 'f00dfee'])
  })
  it('没有 merged 任务：不跑任何 git；没有进入发布分支的：不迁移也不写事件', async () => {
    const a = fakeBoard()
    const d1 = deps(h)
    expect(await checkReleases({ repo: '/r', mainBranch: 'develop', releaseBranch: 'main', tasks: [task('TK-1', { status: 'done' })], board: a.board, deps: d1 })).toEqual([])
    expect(d1.calls).toEqual([])
    expect(await checkReleases({ repo: '/r', mainBranch: 'develop', releaseBranch: 'main', tasks: [task('TK-2', { mergeCommit: 'c2' })], board: a.board, deps: deps(h) })).toEqual([])
    expect(a.released).toEqual([])
  })
})

describe('checkReleases：发布分支没动就不重复查 (TK-577)', () => {
  const board = { recordMergeInfo: () => Promise.resolve(), markReleased: (ids: string[]) => Promise.resolve(ids) }
  const setup = () => {
    const state = { release: 'r1', included: new Set<string>() }
    const d = deps((a) => (a[0] === 'rev-parse' ? `${state.release}\n` : a[0] === 'rev-list' ? (state.included.has(a[2]?.split('..')[1] ?? '') ? '0\n' : '1\n') : undefined))
    const memo = new Map<string, string>()
    const run = () => checkReleases({ repo: '/r', mainBranch: 'develop', releaseBranch: 'main', tasks: [task('TK-1', { mergeCommit: 'c1' }), task('TK-2', { mergeCommit: 'c2' })], board, deps: d, memo })
    const revLists = () => d.calls.filter((c) => c.startsWith('rev-list')).length
    return { state, d, run, revLists }
  }

  it('第二轮只解析一次发布分支；分支一动立即用新提交重新判定', async () => {
    const { state, d, run, revLists } = setup()
    expect(await run()).toEqual([])
    expect(revLists()).toBe(2)
    d.calls.length = 0
    expect(await run()).toEqual([])
    expect(d.calls).toEqual(['rev-parse --verify main^{commit}'])
    state.release = 'r2'
    state.included.add('c1')
    d.calls.length = 0
    expect(await run()).toEqual(['TK-1'])
    expect(revLists()).toBe(2)
  })

  it('解析不出发布分支时本轮跳过，不用旧结果', async () => {
    const d = deps(() => undefined)
    expect(await checkReleases({ repo: '/r', mainBranch: 'develop', releaseBranch: 'main', tasks: [task('TK-1', { mergeCommit: 'c1' })], board, deps: d, memo: new Map() })).toEqual([])
    expect(d.calls).toHaveLength(1)
  })
})
