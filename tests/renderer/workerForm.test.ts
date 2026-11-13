import { describe, expect, it } from 'vitest'
import type { ProjectConfig } from '@shared/types'
import { CUSTOM_MODEL, modelChoiceOf, resolveModel, sessionConfigOf } from '../../src/renderer/workerForm'
import { upsertProject } from '../../src/renderer/storeLogic'

const project = (slug: string, roles: string[]): ProjectConfig => ({
  slug,
  name: slug,
  repoPath: '/r',
  mainBranch: 'main',
  goal: '',
  worktreeRoot: '/w',
  sessions: roles.map((role) => ({ role, model: 'sonnet', cwd: 'worktree', envProfile: 'claude-official' }))
})

describe('resolveModel', () => {
  it('预设直接使用，自定义取输入并校验', () => {
    expect(resolveModel('opus', '')).toBe('opus')
    expect(resolveModel(CUSTOM_MODEL, '  claude-opus-4-5 ')).toBe('claude-opus-4-5')
    expect(resolveModel(CUSTOM_MODEL, 'opus[1m]')).toBe('opus[1m]')
  })

  it('空、以 - 开头、含空格的自定义模型名非法', () => {
    for (const bad of ['', '  ', '--model', '-x', 'a b']) expect(resolveModel(CUSTOM_MODEL, bad)).toBeUndefined()
  })
})

describe('modelChoiceOf', () => {
  it('预设模型对应下拉项，其他落在自定义', () => {
    expect(modelChoiceOf('haiku')).toEqual({ choice: 'haiku', custom: '' })
    expect(modelChoiceOf('claude-x')).toEqual({ choice: CUSTOM_MODEL, custom: 'claude-x' })
  })
})

describe('upsertProject / sessionConfigOf', () => {
  it('配置变化时替换同 slug 的项目，新项目追加', () => {
    const a = project('a', ['triage'])
    const b = project('b', ['triage'])
    const a2 = project('a', ['triage', 'worker-2'])
    expect(upsertProject([a, b], a2)).toEqual([a2, b])
    expect(upsertProject([a], b)).toEqual([a, b])
  })

  it('按角色取会话配置', () => {
    const p = project('a', ['triage', 'worker-2'])
    expect(sessionConfigOf(p, 'worker-2')?.role).toBe('worker-2')
    expect(sessionConfigOf(p, 'nope')).toBeUndefined()
    expect(sessionConfigOf(undefined, 'x')).toBeUndefined()
  })
})
