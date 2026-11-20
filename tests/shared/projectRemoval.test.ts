import { describe, expect, it } from 'vitest'
import { deleteConfirmed, isArchived, summarizeDelete, visibleProjects } from '../../src/shared/projectRemoval'
import { orderStartedProjects } from '../../src/shared/projectOrder'

describe('deleteConfirmed：输入项目名二次确认', () => {
  it('与项目名一致（忽略首尾空白）才通过；空输入不通过', () => {
    expect(deleteConfirmed('Demo', 'Demo')).toBe(true)
    expect(deleteConfirmed('  Demo ', 'Demo')).toBe(true)
    expect(deleteConfirmed('demo', 'Demo')).toBe(false)
    expect(deleteConfirmed('', '')).toBe(false)
  })
})

describe('summarizeDelete：按已删除 / 已跳过分组，跳过项附原因', () => {
  it('分组与文案', () => {
    const r = summarizeDelete({
      slug: 'demo',
      name: 'Demo',
      items: [
        { kind: 'worktree', target: '/wt/worker-1', ok: true },
        { kind: 'worktree', target: '/wt/worker-2', ok: false, reason: 'worktree 不干净' },
        { kind: 'branch', target: 'task/TK-2', ok: false, reason: '未合入 develop' },
        { kind: 'data', target: '/data/projects/demo', ok: true }
      ]
    })
    expect(r.removed).toEqual(['worktree /wt/worker-1', '数据目录 /data/projects/demo'])
    expect(r.skipped).toEqual(['worktree /wt/worker-2：worktree 不干净', '分支 task/TK-2：未合入 develop'])
  })
})

describe('归档：列表默认隐藏，不参与 ⌃数字 编号', () => {
  const projects = [
    { slug: 'a', name: 'A' },
    { slug: 'b', name: 'B', archived: true },
    { slug: 'c', name: 'C' }
  ]
  it('visibleProjects 默认隐藏已归档，打开开关后全部显示', () => {
    expect(visibleProjects(projects, false).map((p) => p.slug)).toEqual(['a', 'c'])
    expect(visibleProjects(projects, true).map((p) => p.slug)).toEqual(['a', 'b', 'c'])
    expect(isArchived(projects[1])).toBe(true)
  })
  it('orderStartedProjects 跳过已归档项目', () => {
    expect(orderStartedProjects(['a', 'b', 'c'], projects)).toEqual(['a', 'c'])
  })
})
