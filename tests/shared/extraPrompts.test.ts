import { describe, expect, it } from 'vitest'
import { changedExtraKeys, normalizeExtraPrompts, rolesAffectedBy } from '../../src/shared/extraPrompts'
import type { SessionConfig } from '../../src/shared/types'

const s = (role: string, kind?: 'worker'): SessionConfig => ({ role, model: 'm', cwd: 'repo', modelProvider: 'claude-official', ...(kind ? { kind } : {}) })
const sessions = [s('triage'), s('architect'), s('worker-1'), s('ui-worker', 'worker'), s('reviewer')]

describe('normalizeExtraPrompts', () => {
  it('丢弃空白值；全空返回 undefined', () => {
    expect(normalizeExtraPrompts({ common: 'a', worker: '  ', reviewer: '' })).toEqual({ common: 'a' })
    expect(normalizeExtraPrompts({ common: ' ' })).toBeUndefined()
    expect(normalizeExtraPrompts(undefined)).toBeUndefined()
    expect(normalizeExtraPrompts(null)).toBeUndefined()
  })
  it('非法键、非字符串值、超长、非对象被拒绝', () => {
    expect(() => normalizeExtraPrompts({ 'Bad Key': 'x' })).toThrow('不合法')
    expect(() => normalizeExtraPrompts({ common: 1 })).toThrow('字符串')
    expect(() => normalizeExtraPrompts({ common: 'x'.repeat(20_001) })).toThrow('超过')
    expect(() => normalizeExtraPrompts(['a'])).toThrow('对象')
  })
})

describe('rolesAffectedBy / changedExtraKeys', () => {
  it('common → 全部；worker → worker 类（含自定义名）；角色键 → 同名角色', () => {
    expect(rolesAffectedBy('common', sessions)).toEqual(['triage', 'architect', 'worker-1', 'ui-worker', 'reviewer'])
    expect(rolesAffectedBy('worker', sessions)).toEqual(['worker-1', 'ui-worker'])
    expect(rolesAffectedBy('reviewer', sessions)).toEqual(['reviewer'])
    expect(rolesAffectedBy('ghost', sessions)).toEqual([])
  })
  it('只列出内容有变化的键', () => {
    expect(changedExtraKeys({ common: 'a', reviewer: 'r' }, { common: 'a', reviewer: 'r2', worker: 'w' })).toEqual(['reviewer', 'worker'])
    expect(changedExtraKeys(undefined, undefined)).toEqual([])
    expect(changedExtraKeys({ common: 'a' }, undefined)).toEqual(['common'])
  })
})
