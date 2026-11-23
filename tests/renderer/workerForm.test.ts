import { describe, expect, it } from 'vitest'
import type { ProjectConfig } from '@shared/types'
import { contextLimitChoiceOf, CUSTOM_MODEL, LIMIT_CUSTOM, LIMIT_NONE, modelChoiceOf, resolveContextLimitChoice, resolveModel, sessionConfigOf, sessionDetailSections } from '../../src/renderer/workerForm'
import { upsertProject } from '../../src/renderer/storeLogic'

const project = (slug: string, roles: string[]): ProjectConfig => ({
  slug,
  name: slug,
  repoPath: '/r',
  mainBranch: 'main',
  goal: '',
  worktreeRoot: '/w',
  sessions: roles.map((role) => ({ role, model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }))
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

  it('TK-217："用过的自定义模型"列表里的模型直接选中该项，不落"自定义"', () => {
    expect(modelChoiceOf('glm-4.7', ['glm-4.7', 'claude-opus-4-5'])).toEqual({ choice: 'glm-4.7', custom: '' })
    // 不在列表里的非预设模型仍落"自定义"；列表缺失（settings 未加载）不影响旧行为
    expect(modelChoiceOf('glm-5.3-flash[1m]', ['glm-4.7'])).toEqual({ choice: CUSTOM_MODEL, custom: 'glm-5.3-flash[1m]' })
    expect(modelChoiceOf('glm-4.7', undefined)).toEqual({ choice: CUSTOM_MODEL, custom: 'glm-4.7' })
    // 预设优先于列表
    expect(modelChoiceOf('sonnet', ['sonnet'])).toEqual({ choice: 'sonnet', custom: '' })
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

describe('context 上限下拉（TK-95）', () => {
  it('已有上限 → 选项：未设置 = 不限；常用档位；其余落在自定义（k）', () => {
    expect(contextLimitChoiceOf(undefined)).toEqual({ choice: LIMIT_NONE, customK: '' })
    expect(contextLimitChoiceOf(400_000)).toEqual({ choice: '400000', customK: '' })
    expect(contextLimitChoiceOf(350_000)).toEqual({ choice: LIMIT_CUSTOM, customK: '350' })
  })
  it('选项 → 上限：不限 undefined；档位数值；自定义按 k 换算，非法为 null', () => {
    expect(resolveContextLimitChoice(LIMIT_NONE, '')).toBeUndefined()
    expect(resolveContextLimitChoice('600000', '')).toBe(600_000)
    expect(resolveContextLimitChoice(LIMIT_CUSTOM, '350')).toBe(350_000)
    expect(resolveContextLimitChoice(LIMIT_CUSTOM, '1.5')).toBe(1500)
    expect(resolveContextLimitChoice(LIMIT_CUSTOM, 'abc')).toBeNull()
    expect(resolveContextLimitChoice(LIMIT_CUSTOM, '')).toBeNull()
  })
})

describe('sessionDetailSections', () => {
  it('infra 会话不显示档位 / 当前任务 / 删除；worker 全显示', () => {
    expect(sessionDetailSections({ role: 'triage' })).toEqual({ tier: false, currentTask: false, remove: false })
    expect(sessionDetailSections({ role: 'reviewer' })).toEqual({ tier: false, currentTask: false, remove: false })
    expect(sessionDetailSections(undefined).remove).toBe(false)
    expect(sessionDetailSections({ role: 'worker-ui', kind: 'worker' })).toEqual({ tier: true, currentTask: true, remove: true })
    expect(sessionDetailSections({ role: 'worker-1' }).remove).toBe(true)
  })
})
