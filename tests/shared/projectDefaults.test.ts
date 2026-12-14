import { describe, expect, it } from 'vitest'
import { baseName, profileChoiceOf, setupProjectConfig, setupSlugOf, slugify } from '../../src/shared/projectDefaults'
import { applyDraftOp, emptyDraft } from '../../src/shared/setupDraft'
import type { SessionConfig } from '../../src/shared/types'

const sessions: SessionConfig[] = [
  { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' },
  { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official' }
]

describe('projectDefaults', () => {
  it('标识：草案里填了就用它；否则按名称，不合法时按仓库目录名，再不行用 project', () => {
    expect(baseName('/repo/demo-app/')).toBe('demo-app')
    expect(slugify('My App!')).toBe('my-app')
    expect(setupSlugOf('My App', '/repo/x')).toBe('my-app')
    expect(setupSlugOf('演示', '/repo/demo-app')).toBe('demo-app')
    expect(setupSlugOf('演示', '/repo/仓库')).toBe('project')
    expect(setupSlugOf('My App', '/repo/x', ' custom ')).toBe('custom')
  })

  it('默认模型 Profile', () => {
    expect(profileChoiceOf('', ['A', 'Claude Official'], undefined)).toBe('Claude Official')
    expect(profileChoiceOf('', ['A'], undefined)).toBe('A')
    expect(profileChoiceOf('', [], undefined)).toBe('')
  })

  it('项目配置取草案的名称 / 主工作分支 / 目标，会话按角色绑定槽位', () => {
    const d = applyDraftOp(emptyDraft({ name: ' Demo ' }), { op: 'settings', patch: { mainBranch: 'develop', goal: '做演示' } })
    const cfg = setupProjectConfig(d, { repoPath: '/repo/demo', slug: 'demo', worktreeRoot: '/w/demo', modelProfile: 'Claude Official' }, sessions)
    expect(cfg).toMatchObject({ slug: 'demo', name: 'Demo', repoPath: '/repo/demo', mainBranch: 'develop', goal: '做演示', worktreeRoot: '/w/demo', modelProfile: 'Claude Official' })
    expect(cfg.sessions.map((s) => [s.role, s.profileSlot])).toEqual([
      ['triage', 'triage'],
      ['architect', 'plan']
    ])
    expect(setupProjectConfig(d, { repoPath: '/r', slug: 'demo', worktreeRoot: '/w', modelProfile: '' }, sessions).sessions[0].profileSlot).toBeUndefined()
  })

  it('项目配置取草案里的全部设置（TK-481）；没填的不出现，worktree 目录与 Profile 由调用方按默认补', () => {
    const d = applyDraftOp(emptyDraft({ name: 'Demo' }), {
      op: 'settings',
      patch: { mainBranch: 'develop', releaseBranch: 'main', worktreeSetup: './boot.sh', icon: { name: 'Rocket', color: '#3b6fd8' }, mergeChecks: { commands: ['yarn lint'] } }
    })
    const cfg = setupProjectConfig(d, { repoPath: '/repo/demo', slug: 'demo', worktreeRoot: '/w/demo', modelProfile: 'P1' }, sessions)
    expect(cfg).toMatchObject({ releaseBranch: 'main', worktreeSetup: { command: './boot.sh' }, icon: { name: 'Rocket' }, mergeChecks: { commands: ['yarn lint'] }, modelProfile: 'P1' })
    const bare = setupProjectConfig(applyDraftOp(emptyDraft({ name: 'Demo' }), { op: 'settings', patch: { mainBranch: 'main' } }), { repoPath: '/r', slug: 'demo', worktreeRoot: '/w', modelProfile: 'P1' }, sessions)
    for (const k of ['releaseBranch', 'icon', 'worktreeSetup', 'mergeChecks']) expect(bare).not.toHaveProperty(k)
  })
})
