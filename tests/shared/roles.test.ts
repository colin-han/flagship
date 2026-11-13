import { describe, expect, it } from 'vitest'
import { isWorker, roleGroup, taskFilterSummary, validateWorkerName } from '../../src/shared/roles'

describe('isWorker', () => {
  it('显式 kind=worker，或旧配置里的 worker-N（无 kind）', () => {
    expect(isWorker({ role: 'ui-worker', kind: 'worker' })).toBe(true)
    expect(isWorker({ role: 'worker-1' })).toBe(true)
    expect(isWorker({ role: 'worker-12' })).toBe(true)
  })

  it('其余角色（含 architect、infra、无 kind 的自定义名）不是 worker', () => {
    for (const role of ['architect', 'triage', 'reviewer', 'task-manager', 'ui-worker', 'worker-x']) expect(isWorker({ role })).toBe(false)
  })
})

describe('roleGroup', () => {
  it('自定义名的 worker 归 worker 组', () => {
    expect(roleGroup('ui-worker')).toBe('worker')
    expect(roleGroup('triage')).toBe('infra')
  })
})

describe('validateWorkerName', () => {
  const existing = ['triage', 'architect', 'worker-1', 'reviewer', 'task-manager']
  it('合法名字通过', () => {
    for (const n of ['ui-worker', 'ab', 'docs2', 'a'.repeat(31)]) expect(validateWorkerName(n, existing)).toBeUndefined()
  })

  it('格式不合法：大写、数字开头、过短、过长、特殊字符', () => {
    for (const n of ['UI', '1ui', 'a', 'a'.repeat(32), 'ui_worker', 'ui worker', '-ui', '']) {
      expect(validateWorkerName(n, existing)).toContain('名字需以小写字母开头')
    }
  })

  it('保留名与重名被拒绝', () => {
    for (const n of ['triage', 'architect', 'reviewer', 'task-manager', 'worker-manager']) expect(validateWorkerName(n, [])).toContain('保留名')
    expect(validateWorkerName('worker-1', existing)).toContain('已存在')
  })
})

describe('taskFilterSummary', () => {
  it('取首个非空行并截断；空返回 undefined', () => {
    expect(taskFilterSummary('\n  只做界面\n第二行')).toBe('只做界面')
    expect(taskFilterSummary('x'.repeat(70), 10)).toBe(`${'x'.repeat(10)}…`)
    expect(taskFilterSummary('  \n ')).toBeUndefined()
    expect(taskFilterSummary(undefined)).toBeUndefined()
  })
})
