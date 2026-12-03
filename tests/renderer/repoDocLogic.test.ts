import { describe, expect, it } from 'vitest'
import type { Discussion } from '@shared/types'
import { bindingBadges, boundDiscussions, bindPathProblem, canCompareWithRepo, filterBoundDiscussions, topicSourceLabel } from '../../src/renderer/repoDocLogic'
import { fileCandidates } from '../../src/renderer/mentionLogic'

const d = (over: Partial<Discussion>): Discussion => ({ id: 'D-1', title: 't', status: 'discussing', createdBy: 'u', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', body: '', ...over }) as Discussion

describe('repoDocLogic（D-74）', () => {
  it('文档分组：只含绑定讨论（含已定论），Pin 在前，其余更新时间倒序', () => {
    const list = boundDiscussions([d({ id: 'D-1' }), d({ id: 'D-2', repoPath: 'a.md', updatedAt: '2026-01-02T00:00:00Z' }), d({ id: 'D-3', repoPath: 'b.md', status: 'settled', updatedAt: '2026-01-03T00:00:00Z' }), d({ id: 'D-4', repoPath: 'c.md', pinned: true })])
    expect(list.map((x) => x.id)).toEqual(['D-4', 'D-3', 'D-2'])
  })

  it('搜索标题、路径与内容', () => {
    const list = [d({ id: 'D-1', title: '计划', repoPath: 'docs/plan.md', body: '缓存' }), d({ id: 'D-2', title: '其他', repoPath: 'x.md' })]
    expect(filterBoundDiscussions(list, 'plan').map((x) => x.id)).toEqual(['D-1'])
    expect(filterBoundDiscussions(list, '缓存').map((x) => x.id)).toEqual(['D-1'])
    expect(filterBoundDiscussions(list, '').length).toBe(2)
  })

  it('状态标记与可对比', () => {
    expect(bindingBadges(d({ repoPath: 'a.md', repoDraft: true, repoBase: 'x', repoSeen: 'x' })).map((b) => b.key)).toEqual(['draft'])
    expect(bindingBadges(d({ repoPath: 'a.md', repoDraft: true, repoBase: 'x', repoSeen: 'y' })).map((b) => b.key)).toEqual(['draft', 'fileChanged'])
    expect(bindingBadges(d({ repoPath: 'a.md', repoBase: 'x', repoSeen: '' })).map((b) => b.key)).toEqual(['missing'])
    expect(bindingBadges(d({}))).toEqual([])
    expect(canCompareWithRepo(d({ repoPath: 'a.md', repoDraft: true, repoBase: 'x', repoSeen: 'x' }))).toBe(true)
    expect(canCompareWithRepo(d({ repoPath: 'a.md', repoBase: 'x', repoSeen: 'x' }))).toBe(false)
  })

  it('版本来源标记与路径校验', () => {
    expect(topicSourceLabel(undefined)).toBe('')
    expect(topicSourceLabel({ kind: 'repo', commit: 'abc1234' })).toBe('来自提交 abc1234')
    expect(topicSourceLabel({ kind: 'draft' })).toBe('草稿')
    expect(topicSourceLabel({ kind: 'committed', commit: 'abc1234' })).toBe('已入库 abc1234')
    expect(bindPathProblem(' ', undefined)).not.toBeNull()
    expect(bindPathProblem('a.md', 'a.md')).toBe('路径没有变化')
    expect(bindPathProblem('b.md', 'a.md')).toBeNull()
  })

  it('@ 文件候选：已绑定的带 D-n 与状态，末尾是「新建文档」', () => {
    expect(fileCandidates(null)).toEqual([])
    const c = fileCandidates({ files: [{ path: 'docs/a.md', kind: 'md', discussion: { id: 'D-2', status: 'settled', title: 't' } }, { path: 'docs/b.md', kind: 'md' }], create: 'docs/new.md' })
    expect(c.map((x) => x.kind)).toEqual(['file', 'file', 'file'])
    expect(c[0].summary).toContain('D-2')
    expect(c[2].display).toBe('新建文档 docs/new.md')
  })
})
