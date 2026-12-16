import { describe, expect, it } from 'vitest'
import { MAX_DRAFT_ITEMS, applyDraftOp, applyRepoFileToDraft, describeSession, draftBlockReason, draftSummary, emptyDraft, repoFileFields, restoreRepoFile, seedOfDraft, validateSeed, type SetupDraft } from '../../src/shared/setupDraft'
import { parseProjectSettings, serializeProjectSettings, type PortableProjectSettings } from '../../src/shared/projectSettingsFile'
import type { ProjectConfig } from '../../src/shared/types'

const apply = (d: SetupDraft, ...ops: Parameters<typeof applyDraftOp>[1][]): SetupDraft => ops.reduce(applyDraftOp, d)

describe('setupDraft', () => {
  it('设置：修整空白，主工作分支不能含空白；不修改入参，rev 递增', () => {
    const d0 = emptyDraft({ name: 'Demo' })
    const d1 = applyDraftOp(d0, { op: 'settings', patch: { mainBranch: ' develop ', goal: '  做演示  ' } })
    expect(d1.settings).toEqual({ name: 'Demo', mainBranch: 'develop', goal: '做演示' })
    expect(d1.rev).toBe(1)
    expect(d0.settings.mainBranch).toBe('')
    expect(() => applyDraftOp(d1, { op: 'settings', patch: { mainBranch: 'a b' } })).toThrow(/空白/)
  })

  it('讨论 / 任务：新增分配 d1/t1…，按 key 修改，删除后编号不复用；不合法时抛错', () => {
    let d = apply(
      emptyDraft(),
      { op: 'discussion', title: '选型', body: 'x' },
      { op: 'task', title: '骨架', body: 'b' },
      { op: 'task', title: '测试', body: 'c', priority: 'P0', level: 2 }
    )
    expect(d.discussions.map((x) => x.key)).toEqual(['d1'])
    expect(d.tasks.map((x) => [x.key, x.priority, x.level])).toEqual([
      ['t1', 'P1', 3],
      ['t2', 'P0', 2]
    ])
    // 只改标题：沿用原优先级与级别
    d = applyDraftOp(d, { op: 'task', key: 't2', title: '单元测试', body: 'c' })
    expect(d.tasks[1]).toMatchObject({ key: 't2', title: '单元测试', priority: 'P0', level: 2 })
    d = apply(d, { op: 'remove', key: 't2' }, { op: 'task', title: '新任务', body: '' })
    expect(d.tasks.map((x) => x.key)).toEqual(['t1', 't2'])
    expect(() => applyDraftOp(d, { op: 'task', title: '  ', body: '' })).toThrow(/标题不能为空/)
    expect(() => applyDraftOp(d, { op: 'task', title: 'x', body: '', level: 9 })).toThrow(/level/)
    expect(() => applyDraftOp(d, { op: 'task', key: 't9', title: 'x', body: '' })).toThrow(/没有任务草案/)
    expect(() => applyDraftOp(d, { op: 'discussion', key: 'd9', title: 'x', body: '' })).toThrow(/没有讨论草案/)
    expect(() => applyDraftOp(d, { op: 'remove', key: 'x1' })).toThrow(/没有 x1/)
  })

  it('全部设置字段（TK-481）：写入 / 清除 / 校验', () => {
    let d = emptyDraft({ name: 'Demo', repoPath: '/repo/demo' })
    d = applyDraftOp(d, {
      op: 'settings',
      patch: { releaseBranch: ' release ', worktreeRoot: '/wt/demo', worktreeSetup: ' ./boot.sh ', modelProfile: 'P1', slug: 'demo-2', icon: { name: 'Rocket', color: '#3b6fd8' }, mergeChecks: { commands: [' yarn lint '], tiers: [{ name: 'docs', when: ['docs/**'], commands: [] }] } }
    })
    expect(d.settings).toMatchObject({ repoPath: '/repo/demo', releaseBranch: 'release', worktreeRoot: '/wt/demo', worktreeSetup: './boot.sh', modelProfile: 'P1', slug: 'demo-2', icon: { name: 'Rocket' } })
    expect(d.settings.mergeChecks).toEqual({ commands: ['yarn lint'], tiers: [{ name: 'docs', when: ['docs/**'], commands: [] }] })
    const summary = draftSummary(d)
    expect(summary).toMatch(/仓库目录：\/repo\/demo/)
    expect(summary).toMatch(/发布分支：release/)
    expect(summary).toMatch(/合并前检查：默认档 1 条命令、1 个分档/)
    expect(draftSummary(emptyDraft())).toMatch(/发布分支：（默认：与主工作分支相同）[\s\S]*worktree 根目录：（默认/)
    // 空串 / null 恢复默认，其余字段不动
    const c = applyDraftOp(d, { op: 'settings', patch: { releaseBranch: '', worktreeRoot: '', worktreeSetup: '', modelProfile: '', slug: '', icon: null, mergeChecks: null } })
    expect(c.settings).toEqual({ name: 'Demo', mainBranch: '', goal: '', repoPath: '/repo/demo' })
    // 不合法：草案不变（applyDraftOp 不修改入参）
    expect(() => applyDraftOp(d, { op: 'settings', patch: { slug: 'Bad Slug' } })).toThrow(/标识/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { releaseBranch: 'a b' } })).toThrow(/发布分支/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { mainBranch: '-x' } })).toThrow(/以 - 开头/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { worktreeRoot: 'rel/dir' } })).toThrow(/绝对路径/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { repoPath: 'rel/dir' } })).toThrow(/绝对路径/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { icon: { name: 'NoSuchIcon', color: '#000000' } } })).toThrow(/图标/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { mergeChecks: { commands: [] } } })).toThrow(/至少要有一条/)
    expect(d.settings.releaseBranch).toBe('release')
  })

  it('数量上限', () => {
    let d = emptyDraft()
    for (let i = 0; i < MAX_DRAFT_ITEMS; i++) d = applyDraftOp(d, { op: 'task', title: `任务 ${i}`, body: '' })
    expect(() => applyDraftOp(d, { op: 'task', title: '多一个', body: '' })).toThrow(/最多/)
  })

  it('可否创建、seed 与摘要', () => {
    let d = emptyDraft()
    expect(draftBlockReason(d)).toMatch(/项目名称/)
    d = applyDraftOp(d, { op: 'settings', patch: { name: 'Demo' } })
    expect(draftBlockReason(d)).toMatch(/主工作分支/)
    d = apply(d, { op: 'settings', patch: { mainBranch: 'develop' } }, { op: 'task', title: '骨架', body: 'b', priority: 'P2', level: 5 })
    expect(draftBlockReason(d)).toBeNull()
    expect(seedOfDraft(d)).toEqual({ discussions: [], tasks: [{ title: '骨架', body: 'b', priority: 'P2', level: 5 }] })
    d = applyDraftOp(d, { op: 'requirement', text: '# 需求\n' })
    expect(seedOfDraft(d).requirement).toBe('# 需求')
    expect(draftSummary(d)).toContain('t1「骨架」P2 L5')
    expect(draftSummary(d)).toContain('可以创建')
  })

  it('validateSeed 拦下不合法内容', () => {
    expect(() => validateSeed({ discussions: [{ title: '', body: '' }], tasks: [] })).toThrow(/标题/)
    expect(() => validateSeed({ discussions: [], tasks: [{ title: 'x', body: '', priority: 'P3' as 'P0', level: 3 }] })).toThrow(/优先级/)
  })

  it('来自仓库项目设置文件的字段（TK-23）：主题色 / Artifact 目录 / 附加提示词 / 自动休眠 / 会话列表可写入、null 恢复默认；不合法时沿用设置文件的校验', () => {
    let d = emptyDraft({ name: 'Demo', repoPath: '/repo/demo' })
    d = applyDraftOp(d, {
      op: 'settings',
      patch: { themeColor: ' #1a2b3c ', artifactDir: 'docs/artifacts', extraPrompts: { common: '全局', worker: '干活' }, autoHibernate: { enabled: false, idleMin: 30 }, sessions: [{ role: 'worker-9', model: 'sonnet', cwd: 'worktree', modelProvider: 'p', tier: 'H' }] }
    })
    expect(d.settings).toMatchObject({ themeColor: '#1a2b3c', artifactDir: 'docs/artifacts', extraPrompts: { common: '全局', worker: '干活' }, autoHibernate: { enabled: false, idleMin: 30 }, sessions: [{ role: 'worker-9', tier: 'H' }] })
    expect(() => applyDraftOp(d, { op: 'settings', patch: { themeColor: 'red' } })).toThrow(/#rrggbb/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { artifactDir: '/abs' } })).toThrow()
    expect(() => applyDraftOp(d, { op: 'settings', patch: { extraPrompts: { Bad: 'x' } } })).toThrow(/附加提示词/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { autoHibernate: { idleMin: 0 } } })).toThrow(/自动休眠/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { sessions: [{ role: 'x', model: 'sonnet', cwd: 'repo' }] as never } })).toThrow(/modelProvider/)
    expect(() => applyDraftOp(d, { op: 'settings', patch: { sessions: [] } })).toThrow(/sessions/)
    d.settings.sessions = [{ role: 'worker-9', model: 'sonnet', cwd: 'worktree', modelProvider: 'p' }] // 入参不被修改
    expect(d.settings.sessions).toHaveLength(1)
    const cleared = applyDraftOp(d, { op: 'settings', patch: { themeColor: '', artifactDir: '  ', extraPrompts: null, autoHibernate: null, sessions: null } })
    for (const k of ['themeColor', 'artifactDir', 'extraPrompts', 'autoHibernate', 'sessions'] as const) expect(cleared.settings).not.toHaveProperty(k)
    expect(cleared.settings.name).toBe('Demo')
  })
})

describe('仓库项目设置文件预填草案（TK-23）', () => {
  const triage = { role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official' }
  const savedAt = '2026-12-10T10:02:00.000Z'
  const fileOf = (settings: Record<string, unknown> = {}): PortableProjectSettings =>
    parseProjectSettings(JSON.stringify({ version: 1, savedAt, settings: { name: 'Repo Demo', goal: '来自文件的目标', sessions: [triage], ...settings } })).settings
  const file = fileOf({ releaseBranch: 'release', modelProfile: 'Fast', worktreeSetup: { command: './boot.sh', timeoutSec: 60 }, mergeChecks: { commands: ['yarn lint'] }, themeColor: '#112233', artifactDir: 'docs', extraPrompts: { common: '全局' }, autoHibernate: { idleMin: 20 } })
  const read = (d: SetupDraft, settings: PortableProjectSettings = file, opts: { unknownProfile?: string } = {}): SetupDraft =>
    applyRepoFileToDraft(d, { path: '.flagship/settings-develop.json', savedAt, settings }, opts)
  /** 预填前的草案：名称是仓库目录名、标识按名称自动生成，助手已经起草了目标与初始化命令 */
  const before = (over: Partial<SetupDraft['settings']> = {}): SetupDraft => {
    const settings: SetupDraft['settings'] = { name: 'demo', mainBranch: 'develop', goal: '', repoPath: '/repo/demo', ...over }
    return { ...emptyDraft(), settings, requirement: '# 需求', tasks: [{ key: 't1', title: '骨架', body: '', priority: 'P1', level: 3 }], rev: 3 }
  }

  it('可移植字段整份来自文件（文件里没有的即清除）；slug / 仓库目录 / worktree 目录 / 主工作分支与首批内容不动；rev 递增；不修改入参', () => {
    const d0 = before({ slug: 'my-slug', worktreeSetup: './old.sh', icon: { name: 'Rocket', color: '#3b6fd8' }, worktreeRoot: '/wt/demo' })
    const d = read(d0)
    expect(d.settings).toEqual({
      name: 'Repo Demo',
      mainBranch: 'develop',
      goal: '来自文件的目标',
      repoPath: '/repo/demo',
      worktreeRoot: '/wt/demo',
      slug: 'my-slug',
      releaseBranch: 'release',
      worktreeSetup: './boot.sh',
      mergeChecks: { commands: ['yarn lint'] },
      modelProfile: 'Fast',
      themeColor: '#112233',
      artifactDir: 'docs',
      extraPrompts: { common: '全局' },
      autoHibernate: { idleMin: 20 },
      sessions: [triage]
    })
    expect(d.rev).toBe(4)
    expect(d.requirement).toBe('# 需求')
    expect(d.tasks).toEqual(d0.tasks)
    expect(d.repoFile).toEqual({ path: '.flagship/settings-develop.json', savedAt, settings: file, skipped: [] })
    expect(d0.settings).toMatchObject({ name: 'demo', goal: '', worktreeSetup: './old.sh' })
    expect(d0).not.toHaveProperty('repoFile')
    expect(d0.rev).toBe(3)
  })

  it('标识是按旧名称自动生成的时清掉，让它跟着文件里的名称重新生成；用户填过的保留', () => {
    // slug 省略 = 自动：预填后按「Repo Demo」生成 repo-demo
    expect(read(before()).settings).not.toHaveProperty('slug')
    expect(read(before({ slug: 'my-slug' })).settings.slug).toBe('my-slug')
  })

  it('模型 Profile 本机没有时不采用（保持原值）并写进 skipped；图标 / 发布分支 / 自动休眠不合法同样跳过', () => {
    const gone = read(before(), fileOf({ modelProfile: 'Gone' }), { unknownProfile: 'Gone' })
    expect(gone.settings).not.toHaveProperty('modelProfile')
    expect(gone.repoFile?.skipped).toEqual(['模型 Profile「Gone」本机没有，未采用'])
    expect(gone.settings.name).toBe('Repo Demo') // 其余照常预填
    expect(read(before(), fileOf({ modelProfile: 'Gone' })).settings.modelProfile).toBe('Gone') // 本机有就采用
    expect(read(before({ modelProfile: 'Mine' }), fileOf({ modelProfile: 'Gone' }), { unknownProfile: 'Gone' }).settings.modelProfile).toBe('Mine')
    const bad = read(before(), fileOf({ releaseBranch: 'a b', icon: { name: 'NoSuchIcon', color: '#000000' }, autoHibernate: { enabled: 'yes' } }))
    for (const k of ['releaseBranch', 'icon', 'autoHibernate']) expect(bad.settings).not.toHaveProperty(k)
    expect(bad.repoFile?.skipped).toEqual(['发布分支「a b」不合法，未采用', '项目图标不合法，未采用', '自动休眠设置不合法，未采用'])
  })

  it('repoFileFields：仍与文件一致的字段；用户 / 助手改过的不再标。摘要里标「来自仓库文件」并提醒不要改动', () => {
    expect(repoFileFields(before())).toEqual([])
    let d = read(before())
    expect(repoFileFields(d)).toEqual(['name', 'goal', 'releaseBranch', 'themeColor', 'artifactDir', 'worktreeSetup', 'mergeChecks', 'extraPrompts', 'autoHibernate', 'modelProfile', 'sessions'])
    d = applyDraftOp(d, { op: 'settings', patch: { name: '用户改的名字', extraPrompts: null } })
    expect(repoFileFields(d)).toEqual(['goal', 'releaseBranch', 'themeColor', 'artifactDir', 'worktreeSetup', 'mergeChecks', 'autoHibernate', 'modelProfile', 'sessions'])
    const summary = draftSummary(d)
    expect(summary).toContain('项目名称：用户改的名字\n') // 改过的：不标
    expect(summary).toContain('项目目标：来自文件的目标（来自仓库文件）')
    expect(summary).toContain('会话：triage · sonnet · claude-official · 仓库目录（来自仓库文件）')
    expect(summary).toContain('附加提示词：（无）\n')
    expect(summary).toContain('自动休眠：开启，空闲 20 分钟（来自仓库文件）')
    expect(summary).toMatch(
      /^可以创建：[\s\S]*以上标着「来自仓库文件」的设置（项目目标、发布分支、主题色、Artifact 目录、worktree 初始化命令、合并前检查、自动休眠、模型 Profile、会话列表）读自仓库的 \.flagship\/settings-develop\.json[\s\S]*除非用户要求，否则不要改动[\s\S]* setup_settings 改，并在对话里说明改了什么。$/m
    )
    // 没有采用的项目在摘要里说明
    const skipped = draftSummary(read(before(), fileOf({ modelProfile: 'Gone' }), { unknownProfile: 'Gone' }))
    expect(skipped).toMatch(/除非用户要求，否则不要改动[\s\S]*没有采用的：模型 Profile「Gone」本机没有，未采用。$/)
    // 没有文件、或文件里的设置都被改过：不出现这段说明
    expect(draftSummary(before())).not.toContain('来自仓库文件')
    expect(draftSummary(read(before(), fileOf({ name: 'x' })))).toContain('来自仓库文件')
  })

  it('换了仓库 / 主工作分支后没有文件：恢复成预填前的值，repoFile 清除；其余设置沿用草案当前的', () => {
    const b = before({ goal: '助手起草的目标', worktreeSetup: './old.sh', releaseBranch: 'old', mergeChecks: { commands: ['yarn test'] } })
    const filled = read(b)
    const back = restoreRepoFile(filled, b.settings)
    expect(back.settings).toEqual(b.settings)
    expect(back).not.toHaveProperty('repoFile')
    expect(back.rev).toBe(5)
    expect(back.requirement).toBe('# 需求')
    // 预填之后改过的仓库目录 / worktree 目录 / 主工作分支不被恢复覆盖
    const moved = applyDraftOp(filled, { op: 'settings', patch: { repoPath: '/repo/other', worktreeRoot: '/wt/other', mainBranch: 'main' } })
    expect(restoreRepoFile(moved, b.settings).settings).toMatchObject({ repoPath: '/repo/other', worktreeRoot: '/wt/other', mainBranch: 'main', name: 'demo', goal: '助手起草的目标', worktreeSetup: './old.sh' })
    // 文件里的名称带来的自动标识，恢复名称时一并清掉
    const auto = { ...filled, settings: { ...filled.settings, slug: 'repo-demo' } }
    expect(restoreRepoFile(auto, b.settings)).not.toHaveProperty('settings.slug')
    expect(restoreRepoFile({ ...auto, settings: { ...auto.settings, slug: 'custom' } }, b.settings).settings.slug).toBe('custom')
  })

  it('真实文件的往返：项目配置 → 序列化 → 解析 → 预填草案，可移植设置一致', () => {
    const cfg: ProjectConfig = {
      slug: 'demo',
      name: 'Demo',
      repoPath: '/repo/demo',
      mainBranch: 'develop',
      goal: '',
      worktreeRoot: '/wt/demo',
      modelProfile: 'Fast',
      extraPrompts: { worker: '干活前先读 CLAUDE.md' },
      autoHibernate: { enabled: false },
      artifactDir: 'docs/artifacts',
      sessions: [
        { role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'p', profileSlot: 'triage' },
        { role: 'worker-1', model: 'opus', cwd: 'worktree', modelProvider: 'p', tier: 'H', profileSlot: 'worker-high', workerId: 1, displayName: 'W-H-1' }
      ]
    }
    const parsed = parseProjectSettings(serializeProjectSettings(cfg, () => new Date(savedAt)))
    const d = read(before(), parsed.settings)
    expect(d.settings).toMatchObject({ name: 'Demo', goal: '', modelProfile: 'Fast', extraPrompts: { worker: '干活前先读 CLAUDE.md' }, autoHibernate: { enabled: false }, artifactDir: 'docs/artifacts' })
    expect(d.settings.sessions).toEqual([
      { role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'p', profileSlot: 'triage' },
      { role: 'worker-1', model: 'opus', cwd: 'worktree', modelProvider: 'p', tier: 'H', profileSlot: 'worker-high', displayName: 'W-H-1' }
    ])
    expect(describeSession(d.settings.sessions![1])).toBe('worker-1（H） · opus · p · worktree')
  })
})
