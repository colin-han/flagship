import { describe, expect, it, vi } from 'vitest'
import { ProjectLifecycleService, type ProjectLifecycleServiceHost } from '../../../src/main/controller/projectLifecycle'
import { applyDraftOp, emptyDraft, type SetupDraft, type SetupSettingsPatch } from '../../../src/shared/setupDraft'
import type { AppSettings, ProjectConfig } from '../../../src/shared/types'
import type { CreateProjectResult } from '../../../src/shared/ipc'

/** 建项目助手的草案 → 项目配置（TK-481）：草案里填了的用草案，没填的取默认；模型 Profile 必须存在。 */
function harness(settings: Partial<AppSettings> = {}) {
  let draft: SetupDraft = emptyDraft({ name: 'Demo', repoPath: '/repo/demo' })
  const host = {
    setupAssistants: {
      seedFor: () => ({ seed: { discussions: [], tasks: [] }, draft, sessionName: 'flagship-dev-setup-1', repoPath: '/repo/demo' })
    },
    deps: {
      paths: { isDev: false },
      settings: { modelProfiles: { 'Claude Official': {}, Fast: {} }, smartProfiles: { Auto: {} }, defaultModelProfile: undefined, ...settings }
    }
  } as unknown as ProjectLifecycleServiceHost
  const svc = new ProjectLifecycleService(host)
  const created: ProjectConfig[] = []
  vi.spyOn(svc, 'createProject').mockImplementation(async (_w, cfg) => {
    created.push(cfg)
    return { ok: true } as CreateProjectResult
  })
  return {
    svc,
    created,
    set: (patch: SetupSettingsPatch) => {
      draft = applyDraftOp(draft, { op: 'settings', patch: { mainBranch: 'main', ...patch } })
    }
  }
}

describe('createFromSetup：草案里的设置', () => {
  it('草案没填的取默认值：worktree 目录按标识、模型 Profile 取默认，没有发布分支 / 图标 / 初始化 / 合并检查', async () => {
    const h = harness()
    h.set({})
    expect(await h.svc.createFromSetup(1, 'setup-a-1')).toEqual({ ok: true })
    const cfg = h.created[0]
    expect(cfg).toMatchObject({ slug: 'demo', name: 'Demo', repoPath: '/repo/demo', mainBranch: 'main', modelProfile: 'Claude Official' })
    expect(cfg.worktreeRoot).toMatch(/\.flagship\/worktrees\/demo$/)
    for (const k of ['releaseBranch', 'icon', 'worktreeSetup', 'mergeChecks']) expect(cfg).not.toHaveProperty(k)
  })

  it('草案填了的全部用草案值（标识、发布分支、worktree 目录、初始化、合并检查、图标、模型 Profile）', async () => {
    const h = harness()
    h.set({ slug: 'demo-x', releaseBranch: 'release', worktreeRoot: '/wt/demo-x', worktreeSetup: './boot.sh', modelProfile: 'Fast', icon: { name: 'Rocket', color: '#3b6fd8' }, mergeChecks: { commands: ['yarn lint'] } })
    await h.svc.createFromSetup(1, 'setup-a-1')
    expect(h.created[0]).toMatchObject({
      slug: 'demo-x',
      releaseBranch: 'release',
      worktreeRoot: '/wt/demo-x',
      worktreeSetup: { command: './boot.sh' },
      modelProfile: 'Fast',
      icon: { name: 'Rocket' },
      mergeChecks: { commands: ['yarn lint'] }
    })
    expect(h.created[0].sessions.find((s) => s.role === 'architect')?.profileSlot).toBe('plan')
  })

  it('模型 Profile：@default 走全局默认；智能 Profile 可选；不存在的失败且不创建', async () => {
    const h = harness({ defaultModelProfile: 'Fast' })
    h.set({ modelProfile: '@default' })
    await h.svc.createFromSetup(1, 'setup-a-1')
    expect(h.created[0].modelProfile).toBe('@default')
    h.set({ modelProfile: 'Auto' })
    await h.svc.createFromSetup(1, 'setup-a-1')
    expect(h.created[1].modelProfile).toBe('Auto')
    h.set({ modelProfile: 'Nope' })
    const r = await h.svc.createFromSetup(1, 'setup-a-1')
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/「Nope」不存在.*Claude Official/) })
    expect(h.created).toHaveLength(2)
    expect(h.svc.setupPatchError({ modelProfile: 'Fast' })).toBeNull()
    expect(h.svc.setupPatchError({ modelProfile: '' })).toBeNull()
    expect(h.svc.setupPatchError({})).toBeNull()
  })

  it('一个模型 Profile 都没有：提示先去设置页创建', async () => {
    const h = harness({ modelProfiles: {}, smartProfiles: {} })
    h.set({})
    expect(await h.svc.createFromSetup(1, 'setup-a-1')).toMatchObject({ ok: false, message: expect.stringContaining('还没有模型 Profile') })
  })
})
