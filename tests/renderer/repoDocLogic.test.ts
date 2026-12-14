import { describe, expect, it } from 'vitest'
import type { Discussion } from '@shared/types'
import { bindingBadges, bindPathProblem, canCompareWithRepo, topicSourceLabel } from '../../src/renderer/repoDocLogic'
import { fileCandidates } from '../../src/renderer/mentionLogic'

const d = (over: Partial<Discussion>): Discussion => ({ id: 'D-1', title: 't', status: 'discussing', createdBy: 'u', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', body: '', ...over }) as Discussion

describe('repoDocLogic（D-74）', () => {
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
