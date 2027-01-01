import { describe, expect, it } from 'vitest'
import { getTaskChanges, parseNumstat, taskChangesKey } from '../../src/main/git/taskChanges'
import type { GitRun } from '../../src/main/git/gitStatus'
import type { TaskChanges } from '../../src/shared/git'
import { changesSummary, visibleFiles } from '../../src/renderer/components/TaskChangesSection'

const input = { repoPath: '/r', mainBranch: 'develop', status: 'in_progress', branch: 'task/TK-1' }

describe('parseNumstat', () => {
  it('解析增删行与二进制文件，忽略空行', () => {
    expect(parseNumstat('3\t1\ta.ts\n-\t-\timg.png\n\n10\t0\tdir/b file.md\n')).toEqual([
      { path: 'a.ts', added: 3, removed: 1 },
      { path: 'img.png', added: null, removed: null },
      { path: 'dir/b file.md', added: 10, removed: 0 }
    ])
  })
})

describe('getTaskChanges', () => {
  const run: GitRun = async (_cwd, args) => {
    if (args[0] === 'diff') return `${args.join(' ')}\n`.includes('^1') ? '2\t2\tm.ts\n' : '5\t1\tx.ts\n1\t0\ty.ts\n'
    if (args[0] === 'rev-list') return '3\n'
    return 'abc\n'
  }
  it('执行中：三点 diff + 提交数', async () => {
    const c = await getTaskChanges(input, run)
    expect(c).toMatchObject({ kind: 'branch', commits: 3, added: 6, removed: 1 })
    expect(c?.files).toHaveLength(2)
  })
  it('已合并 / 已发布：合并提交相对第一父', async () => {
    for (const status of ['merged', 'released']) {
      const c = await getTaskChanges({ ...input, status, mergeCommit: 'deadbeef' }, run)
      expect(c).toMatchObject({ kind: 'merge', mergeCommit: 'deadbeef', added: 2, removed: 2 })
    }
  })
  it('没有分支也没有合并提交（done）：不显示', async () => {
    expect(await getTaskChanges({ ...input, status: 'done', branch: undefined }, run)).toBeNull()
    expect(await taskChangesKey({ ...input, status: 'done', branch: undefined }, run)).toBeNull()
  })
  it('git 失败：返回 error 而不抛错', async () => {
    const c = await getTaskChanges(input, async () => {
      throw new Error('unknown revision')
    })
    expect(c).toMatchObject({ kind: 'branch', files: [], error: 'unknown revision' })
  })
  it('缓存键随分支 / 主工作分支提交变化，合并提交固定', async () => {
    let n = 0
    const r: GitRun = async () => `sha${n++}\n`
    expect(await taskChangesKey(input, r)).toBe('branch:sha0:sha1')
    expect(await taskChangesKey({ ...input, status: 'merged', mergeCommit: 'c1' }, r)).toBe('merge:c1')
  })
})

describe('改动区块展示逻辑', () => {
  const files = Array.from({ length: 25 }, (_, i) => ({ path: `f${i}.ts`, added: 1, removed: 0 }))
  const c: TaskChanges = { kind: 'branch', commits: 2, files, added: 25, removed: 0 }
  it('超过 20 个文件默认折叠，展开显示全部', () => {
    expect(visibleFiles(c, false)).toHaveLength(20)
    expect(visibleFiles(c, true)).toHaveLength(25)
  })
  it('摘要：分支带提交数，合并不带', () => {
    expect(changesSummary(c)).toBe('2 个提交 · 25 个文件 · +25 −0')
    expect(changesSummary({ ...c, kind: 'merge' })).toBe('25 个文件 · +25 −0')
  })
})
