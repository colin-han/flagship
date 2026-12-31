import type { PreflightItem } from '../../src/shared/projectPreflight'
import type { RepoBranchCheck } from '../../src/shared/repoBranch'
import { mainBranchBlock, newSubRepoForm, rebaseSubRepos, subReposFormOf, subReposOfForm, withRemoteCheck } from '../../src/renderer/subReposLogic'
import { describe, expect, it } from 'vitest'
import type { SessionConfig } from '@shared/types'
import { fillMissingIdentities } from '../../src/shared/workerIdentity'
import { NEW_PROJECT_HASH } from '../../src/shared/startupIntent'
import { applyStartupIntent, baseChoicesOf, buildProjectConfig, defaultBaseOf, defaultProfileName, defaultProfileOptionText, profileChoiceOf, errMsg, missingReason, nextFormState, settingsFormOf, settingsFormProblem, formAppMerge, reposWithoutChecks, settingsPatchOf, slugify, SLUG_RE } from '../../src/renderer/newProjectLogic'

const defaults: SessionConfig[] = [
  { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' },
  { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official' },
  { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' },
  { role: 'reviewer', model: 'sonnet', cwd: 'integration', modelProvider: 'claude-official' }
]

const form = {
  name: 'Flagship',
  slug: 'flagship',
  repoPath: '/repo/flagship',
  mainBranch: 'develop',
  goal: '# 目标',
  worktreeRoot: '/repo/flagship-worktrees',
  modelProfile: 'Claude Official'
}

describe('buildProjectConfig', () => {
  it('保留默认会话的模型与 provider（只作回退），全部绑定槽位（TK-298）', () => {
    const cfg = buildProjectConfig(form, defaults)
    expect(cfg.sessions.map((s) => [s.role, s.model])).toEqual([
      ['triage', 'haiku'],
      ['architect', 'opus'],
      ['worker-1', 'sonnet'],
      ['reviewer', 'sonnet']
    ])
    expect(cfg.sessions.every((s) => s.modelProvider === 'claude-official')).toBe(true)
    expect(cfg.sessions.map((s) => s.cwd)).toEqual(['repo', 'worktree', 'worktree', 'integration'])
    expect(cfg.sessions.map((s) => [s.role, s.profileSlot])).toEqual([
      ['triage', 'triage'],
      ['architect', 'plan'],
      ['worker-1', 'worker-high'],
      ['reviewer', 'reviewer']
    ])
    expect(cfg).toMatchObject({ slug: 'flagship', name: 'Flagship', repoPath: '/repo/flagship', mainBranch: 'develop', modelProfile: 'Claude Official' })
  })

  it('完整默认会话的槽位：task-manager → triage，worker-2/3 → middle，worker-4/5 → low（TK-367）', () => {
    const all: SessionConfig[] = ['triage', 'architect', 'worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5', 'reviewer', 'task-manager'].map((role) => ({ role, model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }))
    expect(buildProjectConfig(form, all).sessions.map((s) => `${s.role}:${s.profileSlot}`)).toEqual([
      'triage:triage',
      'architect:plan',
      'worker-1:worker-high',
      'worker-2:worker-middle',
      'worker-3:worker-middle',
      'worker-4:worker-low',
      'worker-5:worker-low',
      'reviewer:reviewer',
      'task-manager:triage'
    ])
  })

  it('trims text fields；没有 Profile 时不绑定槽位', () => {
    const cfg = buildProjectConfig({ ...form, name: ' X ', mainBranch: ' main ', modelProfile: '' }, defaults)
    expect(cfg.name).toBe('X')
    expect(cfg.mainBranch).toBe('main')
    expect(cfg.sessions[1].model).toBe('opus')
    expect(cfg.sessions.some((s) => s.profileSlot !== undefined)).toBe(false)
    expect(cfg.modelProfile).toBeUndefined()
  })
})

describe('新项目的会话编号与显示名（TK-298）', () => {
  it('绑定槽位后 fillMissingIdentities 生成 W-0 Architect、W-H-1、W-M-1、W-M-2、W-L-1、W-L-2', () => {
    const all: SessionConfig[] = ['triage', 'architect', 'worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5', 'reviewer', 'task-manager'].map((role) => ({ role, model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }))
    const cfg = buildProjectConfig(form, all)
    const { sessions } = fillMissingIdentities(cfg)
    expect(sessions.filter((x) => x.workerId !== undefined).map((x) => `${x.role}=W-${x.workerId}（${x.displayName}）`)).toEqual([
      'architect=W-0（Architect）',
      'worker-1=W-1（W-H-1）',
      'worker-2=W-2（W-M-1）',
      'worker-3=W-3（W-M-2）',
      'worker-4=W-4（W-L-1）',
      'worker-5=W-5（W-L-2）'
    ])
  })
})

describe('defaultProfileName', () => {
  it('Claude Official 存在就用它，否则第一个，都没有返回 undefined', () => {
    expect(defaultProfileName(['GLM', 'Claude Official'])).toBe('Claude Official')
    expect(defaultProfileName(['GLM', 'Other'])).toBe('GLM')
    expect(defaultProfileName([])).toBeUndefined()
  })
})

describe('slugify', () => {
  it.each([
    ['Flagship', 'flagship'],
    ['My  Cool_Project!', 'my-cool-project'],
    ['123 app', 'p-123-app'],
    ['项目', ''],
    ['--9--', 'p-9']
  ])('%s -> %s', (name, slug) => {
    expect(slugify(name)).toBe(slug)
  })

  it('caps at 31 chars and stays valid', () => {
    const s = slugify('a'.repeat(50))
    expect(s).toHaveLength(31)
    expect(SLUG_RE.test(s)).toBe(true)
  })
})

describe('errMsg', () => {
  it('strips the Electron invoke prefix and keeps all lines', () => {
    const e = new Error("Error invoking remote method 'flagship:createProject': GitSetupError: 第一行\n第二行")
    expect(errMsg(e)).toBe('第一行\n第二行')
  })
  it('leaves other messages unchanged', () => {
    expect(errMsg(new Error('分支 develop 不存在'))).toBe('分支 develop 不存在')
    expect(errMsg('x')).toBe('x')
  })
})

describe('missingReason', () => {
  it('is null for a complete form and names the first problem otherwise', () => {
    expect(missingReason(form)).toBeNull()
    expect(missingReason({ ...form, name: '' })).toMatch(/名称/)
    expect(missingReason({ ...form, slug: '' })).toMatch(/slug/)
    expect(missingReason({ ...form, repoPath: ' ' })).toMatch(/仓库/)
    expect(missingReason({ ...form, modelProfile: '' })).toMatch(/Profile/)
  })
})

describe('worktree 初始化命令（新项目 / 项目设置）', () => {
  it('buildProjectConfig：填了才写入 worktreeSetup，空白不写', () => {
    expect(buildProjectConfig({ ...form, worktreeSetup: ' ./scripts/bootstrap.sh ' }, defaults).worktreeSetup).toEqual({ command: './scripts/bootstrap.sh' })
    expect(buildProjectConfig({ ...form, worktreeSetup: '  ' }, defaults)).not.toHaveProperty('worktreeSetup')
    expect(buildProjectConfig(form, defaults)).not.toHaveProperty('worktreeSetup')
  })

  const cfg = buildProjectConfig({ ...form, worktreeSetup: './b.sh' }, defaults)
  it('settingsPatchOf：无变化为 undefined，只提交变化的字段', () => {
    expect(settingsPatchOf(cfg, settingsFormOf(cfg))).toBeUndefined()
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), name: ' 新名字 ' })).toEqual({ name: '新名字' })
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), worktreeSetup: './c.sh', timeoutSec: '120' })).toEqual({ worktreeSetup: { command: './c.sh', timeoutSec: 120 } })
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), worktreeSetup: '' })).toEqual({ worktreeSetup: null })
    // 消息直达 Architect（TK-555）：打开存 true，关闭清除
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), directToArchitect: true })).toEqual({ directToArchitect: true })
    expect(settingsPatchOf({ ...cfg, directToArchitect: true }, { ...settingsFormOf(cfg), directToArchitect: false })).toEqual({ directToArchitect: null })
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), appMerge: true })).toEqual({ appMerge: true })
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), pushAfterMerge: true })).toEqual({ pushAfterMerge: true })
    expect(settingsPatchOf({ ...cfg, pushAfterMerge: true }, settingsFormOf(cfg))).toEqual({ pushAfterMerge: null })
    // 调研交给只读临时 agent：要和「消息直达 Architect」一起打开
    expect(settingsFormProblem({ ...settingsFormOf(cfg), research: true })).toContain('要和「消息直达 Architect」一起打开')
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), directToArchitect: true, research: true, researchSlot: 'worker-high' })).toEqual({ directToArchitect: true, research: true, researchSlot: 'worker-high' })
    expect(settingsPatchOf({ ...cfg, researchSlot: 'worker-high' }, settingsFormOf(cfg))).toEqual({ researchSlot: null })
    const bare = { ...cfg, mergeChecks: undefined }
    expect(settingsFormProblem({ ...settingsFormOf(bare), appMerge: true })).toContain('需要先设置合并检查')
    expect(settingsFormProblem({ ...settingsFormOf({ ...cfg, mergeChecks: { commands: ['make check'] } }), appMerge: true })).toBeNull()
  })
  it('子仓库：检查命令、合入方式、手工添加随表单保存；待决定的原工作分支不提交；有子仓库时一律由 app 合并，可以先不设合并检查', () => {
    const reg = { ...cfg, subRepos: [{ path: 'libs/web', branch: 'next' }] }
    const f = settingsFormOf(reg)
    expect(settingsPatchOf(reg, f)).toBeUndefined()
    const web = { ...f.subRepos[0]!, checks: 'make lint\nmake test\n', landing: 'rebase' as const }
    expect(settingsPatchOf(reg, { ...f, subRepos: [web, { ...newSubRepoForm('deep/a/b', true), noChecks: true }] })).toEqual({
      subRepos: [{ path: 'deep/a/b', manual: true, checks: 'none' }, { path: 'libs/web', checks: ['make lint', 'make test'], landing: 'rebase' }]
    })
    expect(settingsPatchOf(reg, { ...f, subRepos: [] })).toEqual({ subRepos: null })
    expect(settingsFormProblem({ ...f, subRepos: [{ ...web, checks: 'x'.repeat(501) }] })).toContain('超过 500 字符')
    expect([formAppMerge(f), formAppMerge(settingsFormOf(cfg))]).toEqual([true, false])
    expect(settingsFormProblem({ ...f, appMerge: true })).toBeNull()
    expect(settingsPatchOf(reg, { ...f, name: 'x' })).toEqual({ name: 'x' }) // 不顺带改开关
    expect(reposWithoutChecks(f)).toEqual(['主仓库', 'libs/web'])
    expect(reposWithoutChecks({ ...settingsFormOf({ ...reg, mergeChecks: { commands: ['make check'] } }), subRepos: [web] })).toEqual([])
    expect(reposWithoutChecks(settingsFormOf(cfg))).toEqual([]) // 没有子仓库的项目不提示
  })
  it('子仓库：重新扫描等操作改了列表后，没保存的修改还在', () => {
    const prev = [{ path: 'api' }, { path: 'old', manual: true as const }]
    const form = [{ ...subReposFormOf(prev)[0]!, noChecks: true }, newSubRepoForm('deep/a/b', true)]
    expect(subReposOfForm(rebaseSubRepos(form, prev, [{ path: 'api' }, { path: 'old', manual: true }, { path: 'web' }]))).toEqual([{ path: 'api', checks: 'none' }, { path: 'deep/a/b', manual: true }, { path: 'web' }])
  })
  it('预检的主工作分支按远端结果改写：远端有就不提议新建；没查完、连不上不当作没有；远端也没有才让选基线', () => {
    const item: PreflightItem = { id: 'mainBranch', level: 'error', title: '主工作分支 work 不存在', alternatives: ['main'], fix: { id: 'createMainBranch', label: '创建 work', changes: [], base: 'main' } }
    const c = (state: RepoBranchCheck['state']): RepoBranchCheck => ({ state, branch: 'work', remote: 'origin', remotes: ['origin'] })
    expect(withRemoteCheck([item], c('use-remote'))[0]).toMatchObject({ level: 'ok' })
    for (const [check, level] of [[undefined, 'warn'], [c('unreachable'), 'error'], [c('use-remote'), 'ok']] as const) expect(withRemoteCheck([item], check)[0]).toSatisfy((i: PreflightItem) => i.level === level && i.fix === undefined)
    expect(withRemoteCheck([item], c('none'))).toEqual([item])
    expect(mainBranchBlock(c('unreachable'))).toContain('要先处理')
    expect(mainBranchBlock(c('none'))).toBeNull()
  })
  it('autoHibernate：缺省开启；关闭 / 自定义分钟写入，回到默认清除为 null；分钟数校验', () => {
    const f = settingsFormOf(cfg)
    expect(f).toMatchObject({ hibernateEnabled: true, hibernateIdleMin: '' })
    expect(settingsPatchOf(cfg, { ...f, hibernateEnabled: false })).toEqual({ autoHibernate: { enabled: false } })
    expect(settingsPatchOf(cfg, { ...f, hibernateIdleMin: '30' })).toEqual({ autoHibernate: { enabled: true, idleMin: 30 } })
    const custom = { ...cfg, autoHibernate: { enabled: true, idleMin: 30 } }
    expect(settingsPatchOf(custom, settingsFormOf(custom))).toBeUndefined()
    expect(settingsPatchOf(custom, { ...settingsFormOf(custom), hibernateIdleMin: '' })).toEqual({ autoHibernate: null })
    expect(settingsFormProblem({ ...f, hibernateIdleMin: '0' })).toContain('休眠空闲时间')
    expect(settingsFormProblem({ ...f, hibernateIdleMin: '1.5' })).toContain('休眠空闲时间')
    expect(settingsFormProblem({ ...f, hibernateIdleMin: '15' })).toBeNull()
  })
  it('发布分支：新项目填了才写入；项目设置可修改、清空为 null', () => {
    expect(buildProjectConfig({ ...form, releaseBranch: ' main ' }, defaults).releaseBranch).toBe('main')
    expect(buildProjectConfig({ ...form, releaseBranch: '  ' }, defaults)).not.toHaveProperty('releaseBranch')
    expect(buildProjectConfig(form, defaults)).not.toHaveProperty('releaseBranch')
    const withRb = buildProjectConfig({ ...form, releaseBranch: 'main' }, defaults)
    expect(settingsFormOf(withRb).releaseBranch).toBe('main')
    expect(settingsPatchOf(withRb, settingsFormOf(withRb))).toBeUndefined()
    expect(settingsPatchOf(withRb, { ...settingsFormOf(withRb), releaseBranch: 'release' })).toEqual({ releaseBranch: 'release' })
    expect(settingsPatchOf(withRb, { ...settingsFormOf(withRb), releaseBranch: '' })).toEqual({ releaseBranch: null })
    // 旧 project.json 里残留的 keywords（已下线的匹配词，TK-392）读取时忽略，不进表单也不触发补丁
    const legacy = { ...cfg, keywords: ['卡片', '停靠'] } as typeof cfg
    expect(settingsFormOf(legacy)).not.toHaveProperty('keywords')
    expect(settingsPatchOf(legacy, settingsFormOf(legacy))).toBeUndefined()
    const none = buildProjectConfig(form, defaults)
    expect(settingsPatchOf(none, { ...settingsFormOf(none), releaseBranch: 'main' })).toEqual({ releaseBranch: 'main' })
  })
  it('项目图标：新项目选了才写入；项目设置可修改、清除为 null', () => {
    const icon = { name: 'Rocket', color: '#3b6fd8' }
    expect(buildProjectConfig({ ...form, icon }, defaults).icon).toEqual(icon)
    expect(buildProjectConfig(form, defaults)).not.toHaveProperty('icon')
    const withIcon = buildProjectConfig({ ...form, icon }, defaults)
    expect(settingsFormOf(withIcon).icon).toEqual(icon)
    expect(settingsPatchOf(withIcon, settingsFormOf(withIcon))).toBeUndefined()
    expect(settingsPatchOf(withIcon, { ...settingsFormOf(withIcon), icon: { name: 'Leaf', color: '#2f9e6e' } })).toEqual({ icon: { name: 'Leaf', color: '#2f9e6e' } })
    expect(settingsPatchOf(withIcon, { ...settingsFormOf(withIcon), icon: undefined })).toEqual({ icon: null })
    const none = buildProjectConfig(form, defaults)
    expect(settingsPatchOf(none, { ...settingsFormOf(none), icon })).toEqual({ icon })
  })
  it('仓库文件图标：新项目可带 kind=file；库图标 ↔ 文件图标切换产生补丁', () => {
    const file = { kind: 'file' as const, path: 'resources/icon.png' }
    expect(buildProjectConfig({ ...form, icon: file }, defaults).icon).toEqual(file)
    const withFile = buildProjectConfig({ ...form, icon: file }, defaults)
    expect(settingsPatchOf(withFile, settingsFormOf(withFile))).toBeUndefined()
    expect(settingsPatchOf(withFile, { ...settingsFormOf(withFile), icon: { name: 'Rocket', color: '#3b6fd8' } })).toEqual({ icon: { name: 'Rocket', color: '#3b6fd8' } })
    expect(settingsPatchOf(withFile, { ...settingsFormOf(withFile), icon: { kind: 'file', path: 'docs/logo.svg' } })).toEqual({ icon: { kind: 'file', path: 'docs/logo.svg' } })
    expect(settingsPatchOf(withFile, { ...settingsFormOf(withFile), icon: undefined })).toEqual({ icon: null })
  })
  it('settingsPatchOf：本来没配置时清空不产生修改', () => {
    const none = buildProjectConfig(form, defaults)
    expect(settingsPatchOf(none, settingsFormOf(none))).toBeUndefined()
  })
  it('settingsFormProblem：名称、单行、超时范围', () => {
    const f = settingsFormOf(cfg)
    expect(settingsFormProblem(f)).toBeNull()
    expect(settingsFormProblem({ ...f, name: ' ' })).toContain('名称')
    expect(settingsFormProblem({ ...f, worktreeSetup: 'a\nb' })).toContain('单行')
    expect(settingsFormProblem({ ...f, timeoutSec: '0' })).toContain('超时')
    expect(settingsFormProblem({ ...f, timeoutSec: 'abc' })).toContain('超时')
    expect(settingsFormProblem({ ...f, timeoutSec: '' })).toBeNull()
  })
})

describe('附加提示词表单 (TK-44)', () => {
  const base = buildProjectConfig(form, defaults)
  it('settingsPatchOf：没改不提交；改了提交规整后的整份 map；清空为 null', () => {
    expect(settingsPatchOf(base, settingsFormOf(base))).toBeUndefined()
    const f = { ...settingsFormOf(base), extra: { reviewer: 'R', worker: '  ' } }
    expect(settingsPatchOf(base, f)).toEqual({ extraPrompts: { reviewer: 'R' } })
    const cfg = { ...base, extraPrompts: { reviewer: 'R' } }
    expect(settingsPatchOf(cfg, settingsFormOf(cfg))).toBeUndefined()
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), extra: { reviewer: '  ' } })).toEqual({ extraPrompts: null })
  })
  it('settingsFormProblem：超长附加提示词被拦下', () => {
    expect(settingsFormProblem({ ...settingsFormOf(base), extra: { common: 'x'.repeat(20_001) } })).toContain('超过')
  })
})

describe('nextFormState', () => {
  it('ok -> done', () => {
    expect(nextFormState({ ok: true })).toEqual({ kind: 'done' })
  })
  it('BRANCH_MISSING -> confirmBranch with the branch name', () => {
    expect(nextFormState({ ok: false, code: 'BRANCH_MISSING', branch: 'develop', message: 'x' })).toEqual({
      kind: 'confirmBranch',
      branch: 'develop',
      branches: []
    })
  })
  it('BRANCH_MISSING 带基线候选与建议基线（TK-519）', () => {
    expect(nextFormState({ ok: false, code: 'BRANCH_MISSING', branch: 'feature/demo', message: 'x', baseBranches: ['master', 'develop'], suggestedBase: 'master' })).toEqual({
      kind: 'confirmBranch',
      branch: 'feature/demo',
      branches: ['master', 'develop'],
      suggested: 'master'
    })
  })
  it('确认框默认基线与选项（TK-519）：建议基线 → 第一个分支 → 没有分支时从 HEAD', () => {
    expect(defaultBaseOf({ branch: 'b', branches: ['master', 'develop'], suggested: 'develop' })).toBe('develop')
    expect(defaultBaseOf({ branch: 'b', branches: ['master', 'develop'] })).toBe('master')
    expect(defaultBaseOf({ branch: 'b', branches: [] })).toBe('HEAD')
    expect(baseChoicesOf({ branch: 'b', branches: ['master'] })).toEqual([{ value: 'master', label: 'master' }])
    expect(baseChoicesOf({ branch: 'b', branches: [] })).toEqual([{ value: 'HEAD', label: '当前 HEAD 提交' }])
  })
  it('BRANCH_MISSING without branch falls back to a plain error', () => {
    expect(nextFormState({ ok: false, code: 'BRANCH_MISSING', message: 'm' })).toEqual({ kind: 'error', message: 'm' })
  })
  it('other failures -> error with the message', () => {
    expect(nextFormState({ ok: false, code: 'NOT_A_REPO', message: '不是仓库' })).toEqual({
      kind: 'error',
      message: '不是仓库'
    })
    expect(nextFormState({ ok: false, message: '失败' })).toEqual({ kind: 'error', message: '失败' })
  })
})

describe('applyStartupIntent（TK-155）', () => {
  it('带 new-project 意图且未绑定项目：打开新建项目表单', () => {
    let opened = 0
    expect(applyStartupIntent(NEW_PROJECT_HASH, false, () => opened++)).toBe(true)
    expect(opened).toBe(1)
  })
  it('不带意图（恢复窗口 / 打开已有项目 / 状态窗口 hash）：不打开', () => {
    let opened = 0
    expect(applyStartupIntent('', false, () => opened++)).toBe(false)
    expect(applyStartupIntent('#cost', false, () => opened++)).toBe(false)
    expect(opened).toBe(0)
  })
  it('窗口已绑定项目时忽略意图', () => {
    let opened = 0
    expect(applyStartupIntent(NEW_PROJECT_HASH, true, () => opened++)).toBe(false)
    expect(opened).toBe(0)
  })
})

describe('默认 Profile（TK-332）', () => {
  const names = ['Claude Official', '性能组']
  it('profileChoiceOf：已设置默认 Profile 时新建项目默认选中 @default；没设置沿用 Claude Official / 第一个', () => {
    expect(profileChoiceOf('', names, '性能组')).toBe('@default')
    expect(profileChoiceOf('', names, undefined)).toBe('Claude Official')
    expect(profileChoiceOf('', ['A'], undefined)).toBe('A')
    expect(profileChoiceOf('', [], undefined)).toBe('')
  })
  it('profileChoiceOf：用户的选择保留（存在的 Profile / 有效的 @default）；默认 Profile 已不存在时 @default 失效', () => {
    expect(profileChoiceOf('性能组', names, '性能组')).toBe('性能组')
    expect(profileChoiceOf('@default', names, '性能组')).toBe('@default')
    expect(profileChoiceOf('@default', names, undefined)).toBe('Claude Official')
    expect(profileChoiceOf('@default', names, '已删除')).toBe('Claude Official')
    expect(profileChoiceOf('不存在', names, undefined)).toBe('Claude Official')
  })
  it('defaultProfileOptionText', () => {
    expect(defaultProfileOptionText('性能组')).toBe('默认 Profile（当前：性能组）')
    expect(defaultProfileOptionText(undefined)).toBe('默认 Profile（未设置）')
  })
  it('项目设置表单：@default 作为普通值保存 / 比较', () => {
    const cfg = buildProjectConfig({ name: 'F', slug: 'f', repoPath: '/r', mainBranch: 'main', goal: '', worktreeRoot: '/w', modelProfile: '@default' }, [])
    expect(cfg.modelProfile).toBe('@default')
    expect(settingsFormOf(cfg).modelProfile).toBe('@default')
    expect(settingsPatchOf(cfg, settingsFormOf(cfg))).toBeUndefined()
    expect(settingsPatchOf(cfg, { ...settingsFormOf(cfg), modelProfile: 'A' })).toEqual({ modelProfile: 'A' })
  })
})
