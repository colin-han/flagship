import { describe, expect, it } from 'vitest'
import { parseProjectSettings, type ProjectSettingsFile } from '../../src/shared/projectSettingsFile'
import { REPO_PREFILL_LABELS, repoPrefillKey, repoPrefillOf, repoPrefillWarning, restoreRepoPrefill, withDerivedSlug } from '../../src/renderer/repoSettingsPrefill'
import { EMPTY_MERGE_CHECKS_FORM } from '../../src/renderer/mergeChecksLogic'
import type { NewProjectFormValues } from '../../src/renderer/newProjectLogic'

/**
 * 新建项目表单的预填（D-6 / TK-23）：仓库里已有该主工作分支的设置文件时，用它填表单里有的字段。
 */
const savedAt = '2026-12-10T10:02:00.000Z'
const fileOf = (settings: Record<string, unknown> = {}): ProjectSettingsFile => {
  const file = parseProjectSettings(
    JSON.stringify({ version: 1, savedAt, settings: { name: 'Repo Demo', goal: '', sessions: [{ role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' }], ...settings } })
  )
  return file
}
const emptyForm = (): NewProjectFormValues => ({
  name: '',
  slug: '',
  repoPath: '/repo/demo',
  mainBranch: 'develop',
  releaseBranch: '',
  goal: '',
  worktreeRoot: '/wt/demo',
  worktreeSetup: '',
  mergeChecks: EMPTY_MERGE_CHECKS_FORM,
  modelProfile: ''
})

describe('repoPrefillOf：设置文件 → 表单字段', () => {
  it('只填表单里有的字段：名称、目标、发布分支、图标、初始化命令、合并前检查、模型 Profile', () => {
    const file = fileOf({
      name: '仓库里的项目',
      goal: '来自文件的目标',
      releaseBranch: 'release',
      icon: { name: 'Rocket', color: '#3b6fd8' },
      worktreeSetup: { command: './scripts/bootstrap.sh', timeoutSec: 120 },
      mergeChecks: { commands: ['yarn lint', 'yarn typecheck'], notes: '合并前必须通过' },
      modelProfile: 'Fast'
    })
    const plan = repoPrefillOf(file.settings)
    expect(plan.values).toEqual({
      name: '仓库里的项目',
      goal: '来自文件的目标',
      releaseBranch: 'release',
      icon: { name: 'Rocket', color: '#3b6fd8' },
      worktreeSetup: './scripts/bootstrap.sh',
      mergeChecks: { commands: 'yarn lint\nyarn typecheck', tiers: [], full: [], nightly: false, nightlyAt: '20:00', autoRelease: false, notes: '合并前必须通过', quickCommands: '', quickTestCommand: '', quickTestFiles: '' },
      modelProfile: 'Fast'
    })
    expect(plan.fields.map((k) => REPO_PREFILL_LABELS[k])).toEqual(['名称', '项目目标', '发布分支', '项目图标', 'worktree 初始化命令', '合并前检查', '模型 Profile'])
    expect(plan.skipped).toEqual([])
  })

  it('文件里没有的字段恢复成未填；表单里没有的可移植设置（会话 / 附加提示词 / 自动休眠 / Artifact 目录 / 主题色）不进表单', () => {
    const file = fileOf({ name: '只有名字', sessions: [{ role: 'worker-9', model: 'sonnet', cwd: 'worktree', modelProvider: 'p', tier: 'H' }], extraPrompts: { common: 'x' }, autoHibernate: { enabled: false }, artifactDir: 'docs', themeColor: '#112233' })
    const plan = repoPrefillOf(file.settings)
    expect(plan.values).toEqual({ name: '只有名字', goal: '', releaseBranch: '', icon: undefined, worktreeSetup: '', mergeChecks: EMPTY_MERGE_CHECKS_FORM, modelProfile: undefined })
    expect(plan.fields).toEqual(['name'])
    expect(plan.values).not.toHaveProperty('sessions')
    expect(plan.values).not.toHaveProperty('extraPrompts')
  })

  it('文件引用的模型 Profile 本机没有时不采用并说明；不合法的发布分支 / 图标同样跳过', () => {
    const file = fileOf({ modelProfile: 'Gone', releaseBranch: 'a b', icon: { name: 'NoSuchIcon', color: '#000000' } })
    const plan = repoPrefillOf(file.settings, { unknownProfile: 'Gone' })
    expect(plan.values.modelProfile).toBeUndefined()
    expect(plan.values.releaseBranch).toBe('')
    expect(plan.values.icon).toBeUndefined()
    expect(plan.skipped).toEqual(['发布分支「a b」不合法，未采用', '项目图标不合法，未采用', '模型 Profile「Gone」本机没有，未采用'])
    expect(plan.fields).toEqual(['name'])
    // 本机有这个 Profile：采用
    expect(repoPrefillOf(file.settings).values.modelProfile).toBe('Gone')
  })
})

describe('清除预填 / 换了仓库或分支后恢复', () => {
  it('restoreRepoPrefill：预填的字段恢复成预填前的值；仓库路径 / 主工作分支 / worktree 目录沿用当前的，标识按名称重新生成（没手动改过时）', () => {
    const base: NewProjectFormValues = { ...emptyForm(), name: 'My Name', slug: 'my-name', goal: '', modelProfile: 'Fast' }
    const file = fileOf({ name: 'Repo Demo', goal: '来自文件的目标', releaseBranch: 'release' })
    const prefilled: NewProjectFormValues = { ...emptyForm(), ...repoPrefillOf(file.settings).values, slug: 'repo-demo', worktreeRoot: '/other/wt', mainBranch: 'develop', repoPath: '/repo/other' }
    const restored = withDerivedSlug(restoreRepoPrefill(prefilled, base), false)
    expect(restored).toMatchObject({ ...base, repoPath: '/repo/other', worktreeRoot: '/other/wt' })
    // 标识手动改过：恢复名称时不动它
    expect(withDerivedSlug(restoreRepoPrefill(prefilled, base), true).slug).toBe('repo-demo')
  })

  it('withDerivedSlug：标识没手动改过时跟着名称走（预填、恢复后各算一次），手动改过的不动', () => {
    const form = { ...emptyForm(), name: 'Repo Demo', slug: 'old' }
    expect(withDerivedSlug(form, false).slug).toBe('repo-demo')
    expect(withDerivedSlug(form, true).slug).toBe('old')
  })
})

describe('读取时机与提示', () => {
  it('repoPrefillKey：绝对路径且填了主工作分支才有；首尾空白忽略', () => {
    expect(repoPrefillKey(emptyForm())).toEqual({ key: '/repo/demo\ndevelop', repoPath: '/repo/demo', mainBranch: 'develop' })
    expect(repoPrefillKey({ ...emptyForm(), repoPath: ' /repo/demo ', mainBranch: ' develop ' }).mainBranch).toBe('develop')
    expect(repoPrefillKey({ ...emptyForm(), mainBranch: ' ' }).key).toBe('')
    expect(repoPrefillKey({ ...emptyForm(), repoPath: 'relative/path' }).key).toBe('')
    expect(repoPrefillKey({ ...emptyForm(), repoPath: '' }).key).toBe('')
  })

  it('repoPrefillWarning：没有文件 / 读取成功不给警告；文件不合法 / 读不了给出路径与原因（去掉「设置文件不合法：」前缀）', () => {
    expect(repoPrefillWarning({ status: 'missing', path: '.flagship/settings-develop.json' })).toBeNull()
    expect(repoPrefillWarning({ status: 'found', path: 'p', file: fileOf() })).toBeNull()
    expect(repoPrefillWarning({ status: 'invalid', path: '.flagship/settings-develop.json', error: '设置文件不合法：不支持的设置文件版本：2（当前支持 1）' })).toBe(
      '仓库的 .flagship/settings-develop.json 没有用来预填（不影响创建）：不支持的设置文件版本：2（当前支持 1）'
    )
    expect(repoPrefillWarning({ status: 'unreadable', path: '.flagship/settings-main.json', error: 'boom' })).toBe('仓库的 .flagship/settings-main.json 没有用来预填（不影响创建）：boom')
  })
})
