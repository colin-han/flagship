import { describe, expect, it } from 'vitest'
import type { SessionRuntime } from '@shared/types'
import { INFRA_ROLES, roleGroup } from '@shared/roles'
import {
  collapsedStorageKey,
  DEFAULT_COLLAPSED,
  groupAddRef,
  groupSessions,
  parseCollapsed,
  summarize
} from '../../src/renderer/sessionGroups'

const s = (role: string, status: SessionRuntime['status'] = 'idle', envOk?: boolean): SessionRuntime => ({
  name: `p-${role}`,
  role,
  model: 'm',
  cwd: '',
  status,
  envOk
})

describe('roleGroup', () => {
  it('triage / reviewer / task-manager / worker-manager 归 infra', () => {
    for (const r of ['triage', 'reviewer', 'task-manager', 'worker-manager']) expect(roleGroup(r)).toBe('infra')
    expect(INFRA_ROLES).toEqual(['triage', 'reviewer', 'task-manager', 'worker-manager'])
  })

  it('architect、worker-N 与未知角色归 worker', () => {
    for (const r of ['architect', 'worker-1', 'worker-12', 'janitor', '']) expect(roleGroup(r)).toBe('worker')
  })
})

describe('groupSessions', () => {
  it('按组归类并保持组内顺序', () => {
    const g = groupSessions([s('triage'), s('architect'), s('worker-1'), s('reviewer'), s('worker-2')])
    expect(g.worker.map((x) => x.role)).toEqual(['architect', 'worker-1', 'worker-2'])
    expect(g.infra.map((x) => x.role)).toEqual(['triage', 'reviewer'])
  })
})

describe('summarize', () => {
  it('统计异常数（failed / offline / envOk=false）与是否有 busy', () => {
    expect(summarize([s('triage', 'idle'), s('reviewer', 'idle')])).toEqual({ total: 2, abnormal: 0, busy: false })
    expect(summarize([s('triage', 'failed'), s('reviewer', 'offline'), s('x', 'idle', false), s('y', 'busy', true)])).toEqual({
      total: 4,
      abnormal: 3,
      busy: true
    })
    expect(summarize([])).toEqual({ total: 0, abnormal: 0, busy: false })
  })
})

describe('parseCollapsed', () => {
  it('没有存储时 infra 默认折叠、worker 默认展开', () => {
    expect(parseCollapsed(null)).toEqual({ worker: false, infra: true })
    expect(DEFAULT_COLLAPSED).toEqual({ worker: false, infra: true })
  })

  it('读取已保存的状态，缺失/错误字段回退默认值，损坏的 JSON 用默认值', () => {
    expect(parseCollapsed('{"worker":true,"infra":false}')).toEqual({ worker: true, infra: false })
    expect(parseCollapsed('{"infra":false}')).toEqual({ worker: false, infra: false })
    expect(parseCollapsed('{"worker":"yes","infra":1}')).toEqual({ worker: false, infra: true })
    expect(parseCollapsed('{oops')).toEqual({ worker: false, infra: true })
    expect(parseCollapsed('null')).toEqual({ worker: false, infra: true })
  })

  it('按项目分别存储', () => {
    expect(collapsedStorageKey('a')).not.toBe(collapsedStorageKey('b'))
  })
})

describe('组头新增 worker 入口（TK-141）', () => {
  it('只有 worker 组有，目标是新增 worker 表单；infra 组没有', () => {
    expect(groupAddRef('worker')).toBe('new-worker')
    expect(groupAddRef('infra')).toBeUndefined()
  })
})
