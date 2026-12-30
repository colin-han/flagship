import { describe, expect, it } from 'vitest'
import type { ProjectConfig } from '../../../src/shared/types'
import { defaultSessions, validateSlug } from '../../../src/main/store/projectStore'
import { migrateDefaultSessionsToIntegration } from '../../../src/main/controller/workerConfig'

const cfg = (over: Partial<ProjectConfig> = {}): ProjectConfig => ({
  slug: 'demo',
  name: 'Demo',
  repoPath: '/repo',
  mainBranch: 'main',
  goal: 'g',
  worktreeRoot: '/wt',
  sessions: defaultSessions(),
  ...over
})

describe('triage / task-manager 工作目录迁到主工作目录（TK-49）', () => {
  it('默认配置里两个角色的 cwd 是 integration（检出主工作分支的目录）', () => {
    const byRole = Object.fromEntries(defaultSessions().map((s) => [s.role, s.cwd]))
    expect(byRole['triage']).toBe('integration')
    expect(byRole['task-manager']).toBe('integration')
    expect(validateSlug('demo')).toBeUndefined()
  })

  it('迁移：cwd 仍是 repo 的 triage / task-manager 改为 integration，返回迁移过的角色', () => {
    const c = cfg({ sessions: defaultSessions().map((s) => (s.role === 'triage' || s.role === 'task-manager' ? { ...s, cwd: 'repo' as const } : s)) })
    const r = migrateDefaultSessionsToIntegration(c)
    expect(r.roles.sort()).toEqual(['task-manager', 'triage'])
    const byRole = Object.fromEntries(r.cfg.sessions.map((s) => [s.role, s.cwd]))
    expect(byRole['triage']).toBe('integration')
    expect(byRole['task-manager']).toBe('integration')
    expect(byRole['reviewer']).toBe('worktree') // 其他会话不动
  })

  it('幂等：已经迁移过（或用户自定义了别的 cwd）时不再改动', () => {
    const moved = migrateDefaultSessionsToIntegration(cfg())
    expect(moved.roles).toEqual([])
    // 用户自定义：task-manager 被用户改成 worktree（不是 repo）——不覆盖
    const custom = cfg({ sessions: defaultSessions().map((s) => (s.role === 'task-manager' ? { ...s, cwd: 'worktree' as const } : s)) })
    expect(migrateDefaultSessionsToIntegration(custom).roles).toEqual([])
  })
})
