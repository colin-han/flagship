import { describe, expect, it } from 'vitest'
import { defaultSessions } from '../../src/main/store/projectStore'
import { applyDraftOp, emptyDraft } from '../../src/shared/setupDraft'
import { setupProjectConfig } from '../../src/shared/projectDefaults'
import { DEFAULT_WORKER_COUNTS, newProjectSessions, parseWorkerCounts, workerCountsWarning, type WorkerCounts } from '../../src/shared/workerCounts'
import { defaultSlotOfRole, fillMissingIdentities } from '../../src/shared/workerIdentity'
import type { SessionConfig } from '../../src/shared/types'

/** 新建项目时各档 worker 数量（TK-619）。 */

const workersOf = (sessions: SessionConfig[]): string[] => {
  const named = fillMissingIdentities({ sessions }).sessions
  return named.filter((s) => s.role.startsWith('worker-')).map((s) => `${s.role}:${s.model}:${s.profileSlot}:${s.displayName}`)
}
const build = (counts: WorkerCounts, slots = true): SessionConfig[] => newProjectSessions(defaultSessions(), slots, counts)

describe('newProjectSessions', () => {
  it('默认数量与现有默认会话完全一致（有 / 没有模型 Profile）', () => {
    const bound = defaultSessions().map((s) => ({ ...s, profileSlot: defaultSlotOfRole(s.role) }))
    expect(build(DEFAULT_WORKER_COUNTS)).toStrictEqual(bound)
    expect(build(DEFAULT_WORKER_COUNTS, false)).toStrictEqual(defaultSessions())
  })

  it('0 / 0 / 0：没有 worker，其余会话不变', () => {
    expect(build({ H: 0, M: 0, L: 0 }).map((s) => s.role)).toEqual(['triage', 'architect', 'reviewer', 'task-manager'])
  })

  it('只有一档：槽位按档位绑定，不看角色名的固定位置', () => {
    expect(workersOf(build({ H: 0, M: 0, L: 2 }))).toEqual(['worker-1:haiku:worker-low:W-L-1', 'worker-2:haiku:worker-low:W-L-2'])
  })

  it('3 / 0 / 1：角色名连续、槽位与显示名正确', () => {
    expect(workersOf(build({ H: 3, M: 0, L: 1 }))).toEqual([
      'worker-1:opus:worker-high:W-H-1',
      'worker-2:opus:worker-high:W-H-2',
      'worker-3:opus:worker-high:W-H-3',
      'worker-4:haiku:worker-low:W-L-1'
    ])
    expect(build({ H: 3, M: 0, L: 1 }).map((s) => s.role)).toEqual(['triage', 'architect', 'worker-1', 'worker-2', 'worker-3', 'worker-4', 'reviewer', 'task-manager'])
  })
})

describe('parseWorkerCounts', () => {
  it('0–5 的整数', () => {
    expect(parseWorkerCounts({ H: '0', M: ' 5 ', L: '2' })).toEqual({ ok: true, value: { H: 0, M: 5, L: 2 } })
  })

  it.each(['-1', '1.5', '6', '', 'x', '1e0'])('非法输入 %j', (bad) => {
    expect(parseWorkerCounts({ H: '1', M: bad, L: '2' })).toEqual({ ok: false, error: 'M 档 worker 数量必须是 0–5 的整数' })
  })
})

describe('workerCountsWarning', () => {
  it('默认数量没有提示；一个都没有时提示', () => {
    expect(workerCountsWarning(DEFAULT_WORKER_COUNTS)).toBeUndefined()
    expect(workerCountsWarning({ H: 0, M: 0, L: 0 })).toBe('没有 worker，任务不会被执行，建好后可以再添加')
  })

  it('缺档时按当前运行模式列出没人能做的级别', () => {
    expect(workerCountsWarning({ H: 0, M: 1, L: 1 })).toBe('按当前运行模式，1 级任务没有 worker 能做')
    expect(workerCountsWarning({ H: 1, M: 0, L: 1 })).toBe('按当前运行模式，3 级任务没有 worker 能做')
    expect(workerCountsWarning({ H: 1, M: 0, L: 1 }, 'poor')).toBe('按当前运行模式，2、3 级任务没有 worker 能做')
  })
})

describe('建项目助手的草案', () => {
  const draft = applyDraftOp(emptyDraft({ name: 'Demo' }), { op: 'settings', patch: { mainBranch: 'main' } })
  const opts = { repoPath: '/repo/demo', slug: 'demo', worktreeRoot: '/wt', modelProfile: 'P1' }

  it('没改数量 = 默认；改过的按草案生成；改回默认就不留字段', () => {
    expect(setupProjectConfig(draft, opts, defaultSessions()).sessions).toStrictEqual(build(DEFAULT_WORKER_COUNTS))
    const none = applyDraftOp(draft, { op: 'settings', patch: { workers: { H: 0, M: 0, L: 0 } } })
    expect(setupProjectConfig(none, opts, defaultSessions()).sessions.map((s) => s.role)).toEqual(['triage', 'architect', 'reviewer', 'task-manager'])
    expect(applyDraftOp(none, { op: 'settings', patch: { workers: { ...DEFAULT_WORKER_COUNTS } } }).settings).not.toHaveProperty('workers')
  })

  it('超出范围的数量被拒绝', () => {
    expect(() => applyDraftOp(draft, { op: 'settings', patch: { workers: { H: 6, M: 0, L: 0 } } })).toThrow('0–5')
  })
})
