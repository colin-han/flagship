import { describe, expect, it } from 'vitest'
import { applyDraftOp, emptyDraft } from '../../src/shared/setupDraft'
import { baseName, setupCreateBlock, setupProjectConfig, setupSlugOf } from '../../src/renderer/setupAssistantLogic'
import type { SessionConfig } from '../../src/shared/types'

const sessions: SessionConfig[] = [
  { role: 'triage', model: 'haiku', cwd: 'repo' },
  { role: 'architect', model: 'opus', cwd: 'integration' }
] as SessionConfig[]

describe('setupAssistantLogic', () => {
  it('标识：按名称，不合法时按仓库目录名，再不行用 project', () => {
    expect(baseName('/repo/demo-app/')).toBe('demo-app')
    expect(setupSlugOf('My App', '/repo/x')).toBe('my-app')
    expect(setupSlugOf('演示', '/repo/demo-app')).toBe('demo-app')
    expect(setupSlugOf('演示', '/repo/仓库')).toBe('project')
  })

  it('创建前的阻塞原因', () => {
    let d = emptyDraft({ name: 'Demo' })
    expect(setupCreateBlock(null, 'demo', '/w', 'P', true)).toMatch(/还没启动/)
    expect(setupCreateBlock(d, 'demo', '/w', 'P', false)).toMatch(/默认会话/)
    expect(setupCreateBlock(d, 'demo', '/w', 'P', true)).toMatch(/主工作分支/)
    d = applyDraftOp(d, { op: 'settings', patch: { mainBranch: 'develop' } })
    expect(setupCreateBlock(d, 'Bad', '/w', 'P', true)).toMatch(/标识/)
    expect(setupCreateBlock(d, 'demo', '', 'P', true)).toMatch(/worktree/)
    expect(setupCreateBlock(d, 'demo', '/w', '', true)).toMatch(/Profile/)
    expect(setupCreateBlock(d, 'demo', '/w', 'P', true)).toBeNull()
  })

  it('项目配置取草案的名称 / 主工作分支 / 目标，其余用默认', () => {
    const d = applyDraftOp(emptyDraft({ name: 'Demo' }), { op: 'settings', patch: { mainBranch: 'develop', goal: '做演示' } })
    const cfg = setupProjectConfig(d, { repoPath: '/repo/demo', slug: 'demo', worktreeRoot: '/w/demo', modelProfile: 'Claude Official' }, sessions)
    expect(cfg).toMatchObject({ slug: 'demo', name: 'Demo', repoPath: '/repo/demo', mainBranch: 'develop', goal: '做演示', worktreeRoot: '/w/demo', modelProfile: 'Claude Official' })
    expect(cfg.sessions.map((s) => s.role)).toEqual(['triage', 'architect'])
  })
})
