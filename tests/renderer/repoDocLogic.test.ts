import { describe, expect, it } from 'vitest'
import type { Discussion } from '@shared/types'
import { bindHint, bindingBadges, bindPathProblem, canCompareWithRepo, repoKindLabel, topicSourceLabel } from '../../src/renderer/repoDocLogic'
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

describe('绑定文案（D-151）', () => {
  it('repoKindLabel：md / html → 文档；旧讨论里绑定的其他文件 → 只读，且不能对比', () => {
    expect(repoKindLabel('docs/a.md')).toBe('文档')
    expect(repoKindLabel('docs/b.html')).toBe('文档')
    expect(repoKindLabel('src/a.ts')).toBe('只读')
    expect(canCompareWithRepo(d({ repoPath: 'src/a.ts', repoDraft: true, repoBase: 'x', repoSeen: 'x' }))).toBe(false)
  })

  it('bindHint 写明只支持 md / html', () => {
    expect(bindHint()).toContain('只支持 md / html')
  })
})
