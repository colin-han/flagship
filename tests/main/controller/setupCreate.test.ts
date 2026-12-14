import { describe, expect, it, vi } from 'vitest'
import { ProjectLifecycleService, type ProjectLifecycleServiceHost } from '../../../src/main/controller/projectLifecycle'
import { applyDraftOp, applyRepoFileToDraft, emptyDraft, type SetupDraft, type SetupSettingsPatch } from '../../../src/shared/setupDraft'
import { parseProjectSettings } from '../../../src/shared/projectSettingsFile'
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
    },
    draft: () => draft,
    setDraft: (d: SetupDraft) => {
      draft = d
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

  it('来自仓库项目设置文件的设置（TK-23）：主题色 / Artifact 目录 / 附加提示词 / 自动休眠 / 会话列表用草案最终的值；有会话列表时不再用默认会话绑定槽位', async () => {
    const h = harness()
    const file = parseProjectSettings(
      JSON.stringify({
        version: 1,
        savedAt: '2026-12-10T10:02:00.000Z',
        settings: {
          name: 'Repo Demo',
          goal: '来自文件的目标',
          modelProfile: 'Fast',
          themeColor: '#112233',
          artifactDir: 'docs/artifacts',
          extraPrompts: { worker: '干活前先读 CLAUDE.md' },
          autoHibernate: { enabled: false },
          sessions: [
            { role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'p', profileSlot: 'triage' },
            { role: 'worker-9', model: 'opus', cwd: 'worktree', modelProvider: 'p', tier: 'H', profileSlot: 'worker-high', displayName: 'W-H-9' }
          ]
        }
      })
    )
    h.set({})
    let draft = h.draft()
    draft = applyRepoFileToDraft(draft, { path: '.flagship/settings-main.json', savedAt: file.savedAt, settings: file.settings })
    // 用户在预览里改了名称、让助手把自动休眠恢复默认：创建用改后的值
    draft = applyDraftOp(draft, { op: 'settings', patch: { name: '我的名字', autoHibernate: null } })
    h.setDraft(draft)
    expect(await h.svc.createFromSetup(1, 'setup-a-1')).toEqual({ ok: true })
    expect(h.created[0]).toMatchObject({
      slug: 'demo', // 标识按预填前的名称 Demo 自动生成，没跟着文件里的名称变（用户没改过标识）
      name: '我的名字',
      mainBranch: 'main',
      goal: '来自文件的目标',
      modelProfile: 'Fast',
      themeColor: '#112233',
      artifactDir: 'docs/artifacts',
      extraPrompts: { worker: '干活前先读 CLAUDE.md' }
    })
    expect(h.created[0]).not.toHaveProperty('autoHibernate')
    expect(h.created[0].sessions).toEqual(file.settings.sessions)
    // 没有会话列表：照旧用默认会话并按角色绑定槽位
    h.setDraft(emptyDraft({ name: 'Demo', repoPath: '/repo/demo' }))
    h.set({})
    await h.svc.createFromSetup(1, 'setup-a-1')
    expect(h.created[1].sessions).toHaveLength(9)
    expect(h.created[1].sessions.find((s) => s.role === 'reviewer')?.profileSlot).toBe('reviewer')
  })

  it('一个模型 Profile 都没有：提示先去设置页创建', async () => {
    const h = harness({ modelProfiles: {}, smartProfiles: {} })
    h.set({})
    expect(await h.svc.createFromSetup(1, 'setup-a-1')).toMatchObject({ ok: false, message: expect.stringContaining('还没有模型 Profile') })
  })
})
