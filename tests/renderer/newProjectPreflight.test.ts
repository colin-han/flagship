import { describe, expect, it } from 'vitest'
import type { PreflightItem } from '../../src/shared/projectPreflight'
import { preflightBlockReason, preflightRequestOf, selectedFixes, type NewProjectFormValues } from '../../src/renderer/newProjectLogic'

const form = (p: Partial<NewProjectFormValues> = {}): NewProjectFormValues => ({ name: 'X', slug: 'x', repoPath: '/r', mainBranch: 'develop', goal: '', worktreeRoot: '/w', ...p })

describe('预检表单逻辑', () => {
  it('路径为空 / 非绝对路径时不预检', () => {
    expect(preflightRequestOf(form({ repoPath: '' }))).toBeNull()
    expect(preflightRequestOf(form({ repoPath: 'rel' }))).toBeNull()
    expect(preflightRequestOf(form({ releaseBranch: ' rel ' }))).toMatchObject({ repoPath: '/r', releaseBranch: 'rel' })
  })
  it('带所选模型 Profile（去首尾空格），预检据此探测该 Profile 用到的 Model Provider；没选则不带', () => {
    expect(preflightRequestOf(form({ modelProfile: ' 性能组 ' }))).toMatchObject({ repoPath: '/r', modelProfile: '性能组' })
    expect(preflightRequestOf(form({ modelProfile: '  ' }))).not.toHaveProperty('modelProfile')
    expect(preflightRequestOf(form())).not.toHaveProperty('modelProfile')
  })
  it('勾选的修复默认全选，可取消', () => {
    const items: PreflightItem[] = [
      { id: 'gitignore', level: 'warn', title: 'a', fix: { id: 'gitignore', label: 'l', changes: [] } },
      { id: 'claudeMd', level: 'warn', title: 'b', fix: { id: 'claudeMd', label: 'l', changes: [] } },
      { id: 'repo', level: 'ok', title: 'c' }
    ]
    expect(selectedFixes(items, new Set())).toEqual(['gitignore', 'claudeMd'])
    expect(selectedFixes(items, new Set(['claudeMd' as const]))).toEqual(['gitignore'])
  })
  it('只有 ✗ 阻止创建；警告与未出结果都不阻止', () => {
    expect(preflightBlockReason(null)).toBeNull()
    expect(preflightBlockReason([{ id: 'clean', level: 'warn', title: 'w' }])).toBeNull()
    expect(preflightBlockReason([{ id: 'repo', level: 'error', title: '不是 git 仓库' }])).toContain('不是 git 仓库')
  })
})
