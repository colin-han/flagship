import { describe, expect, it } from 'vitest'
import type { SessionConfig } from '@shared/types'
import { EMPTY_MERGE_CHECKS_FORM, mergeChecksFormOf, mergeChecksOfForm, sameMergeChecks } from '../../src/renderer/mergeChecksLogic'
import { buildProjectConfig, missingReason, settingsFormOf, settingsFormProblem, settingsPatchOf } from '../../src/renderer/newProjectLogic'
import { projectSettingsDirty } from '../../src/renderer/projectSettingsLogic'

const mc = { commands: ['yarn lint', 'yarn test'], tiers: [{ name: 'docs-only', when: ['docs/**', '**/*.md'], commands: [] }], notes: '说明' }

describe('合并检查表单（TK-421）', () => {
  it('表单 ↔ 值往返一致；全部留空 = 未设置', () => {
    expect(mergeChecksOfForm(mergeChecksFormOf(mc))).toEqual({ ok: true, value: mc })
    expect(mergeChecksOfForm(EMPTY_MERGE_CHECKS_FORM)).toEqual({ ok: true, value: undefined })
    expect(mergeChecksFormOf(undefined)).toEqual(EMPTY_MERGE_CHECKS_FORM)
  })

  it('空行忽略、逐行 trim；完全空白的分档丢弃', () => {
    const r = mergeChecksOfForm({ ...EMPTY_MERGE_CHECKS_FORM, commands: '\n  yarn lint \n\nyarn test\n', tiers: [{ name: '', when: ' ', commands: '' }], notes: '  ' })
    expect(r).toEqual({ ok: true, value: { commands: ['yarn lint', 'yarn test'] } })
  })

  it('有分档或说明但默认命令为空 → 报错；其余规则沿用共享校验', () => {
    const noDefault = mergeChecksOfForm({ ...EMPTY_MERGE_CHECKS_FORM, commands: ' ', notes: 'x' })
    expect(noDefault.ok).toBe(false)
    const dup = mergeChecksOfForm({ ...EMPTY_MERGE_CHECKS_FORM, commands: 'a', tiers: [{ name: 'x', when: 'a', commands: '' }, { name: 'X', when: 'b', commands: '' }] })
    expect(dup).toEqual({ ok: false, error: expect.stringContaining('名称重复') as string })
    const noGlob = mergeChecksOfForm({ ...EMPTY_MERGE_CHECKS_FORM, commands: 'a', tiers: [{ name: 'x', when: '', commands: 'b' }] })
    expect(noGlob.ok).toBe(false)
  })

  it('全量测试：往返一致；可以单独填写；空行忽略；只填重跑命令报错', () => {
    const v = { ...mc, full: { commands: [{ run: 'yarn e2e', retry: 'yarn e2e {files}' }, { run: 'yarn slow' }], nightly: true, nightlyAt: '21:30' } }
    const f = mergeChecksFormOf(v)
    expect(f).toMatchObject({ nightly: true, nightlyAt: '21:30' })
    expect(mergeChecksOfForm(f)).toEqual({ ok: true, value: v })
    expect(mergeChecksOfForm({ ...f, full: [{ run: ' ', retry: '' }] })).toEqual({ ok: true, value: mc })
    expect(mergeChecksOfForm({ ...EMPTY_MERGE_CHECKS_FORM, full: [{ run: 'yarn e2e', retry: '' }] })).toEqual({ ok: true, value: { commands: [], full: { commands: [{ run: 'yarn e2e' }] } } })
    expect(mergeChecksOfForm({ ...f, full: [{ run: '', retry: 'a {files}' }] })).toMatchObject({ ok: false, error: expect.stringContaining('重跑命令') as string })
  })

  it('合并前验证：往返一致；要先打开 app 自动合并', () => {
    const v = { ...mc, verify: { enabled: true, required: ['yarn lint'], groups: [{ name: '单元', files: ['tests/**', 'spec/**'], run: 'yarn t {files}' }], reference: 'yarn list', slot: 'plan' as const } }
    const f = mergeChecksFormOf(v)
    expect(mergeChecksOfForm(f)).toEqual({ ok: true, value: v })
    expect(mergeChecksOfForm({ ...f, verify: false })).toEqual({ ok: true, value: { ...v, verify: { ...v.verify, enabled: undefined } } })
    const s = settingsFormOf({ ...buildProjectConfig({ ...form, mergeChecks: f }, sessions), appMerge: true })
    expect([settingsFormProblem(s), settingsFormProblem({ ...s, appMerge: false })]).toEqual([null, '「合并前验证」要先打开「app 自动合并」'])
  })

  it('直改检查（D-122）：往返一致；可以单独填写', () => {
    const v = { ...mc, quick: { commands: ['yarn lint {files}'], testCommand: 'yarn vitest run {files}', testFiles: ['spec/**'] } }
    expect(mergeChecksOfForm(mergeChecksFormOf(v))).toEqual({ ok: true, value: v })
    expect(mergeChecksOfForm({ ...EMPTY_MERGE_CHECKS_FORM, quickTestCommand: 'a {files}' })).toEqual({ ok: true, value: { commands: [], quick: { testCommand: 'a {files}' } } })
  })

  it('sameMergeChecks：规整后比较', () => {
    expect(sameMergeChecks(undefined, undefined)).toBe(true)
    expect(sameMergeChecks({ commands: [' a '] }, { commands: ['a'] })).toBe(true)
    expect(sameMergeChecks({ commands: ['a'] }, undefined)).toBe(false)
  })
})

const sessions: SessionConfig[] = [{ role: 'reviewer', model: 'sonnet', cwd: 'integration', modelProvider: 'claude-official' }]
const form = { name: 'Demo', slug: 'demo', repoPath: '/repo', mainBranch: 'main', goal: 'g', worktreeRoot: '/repo-wt', modelProfile: 'A' }

describe('新建项目 / 项目设置里的合并检查', () => {
  it('buildProjectConfig：填了才写入，留空或跳过不写；不合法时 missingReason 给出原因', () => {
    expect(buildProjectConfig({ ...form, mergeChecks: mergeChecksFormOf(mc) }, sessions).mergeChecks).toEqual(mc)
    expect(buildProjectConfig({ ...form, mergeChecks: EMPTY_MERGE_CHECKS_FORM }, sessions)).not.toHaveProperty('mergeChecks')
    expect(buildProjectConfig(form, sessions)).not.toHaveProperty('mergeChecks')
    expect(missingReason({ ...form, mergeChecks: mergeChecksFormOf(mc) })).toBeNull()
    expect(missingReason({ ...form, mergeChecks: { ...EMPTY_MERGE_CHECKS_FORM, notes: 'x' } })).toContain('默认命令')
  })

  it('settingsPatchOf：读回无变化；改动提交规整后的值；清空提交 null；问题由 settingsFormProblem 报出', () => {
    const cfg = buildProjectConfig({ ...form, mergeChecks: mergeChecksFormOf(mc) }, sessions)
    const f = settingsFormOf(cfg)
    expect(f.mergeChecks).toEqual(mergeChecksFormOf(mc))
    expect(settingsPatchOf(cfg, f)).toBeUndefined()
    expect(settingsPatchOf(cfg, { ...f, mergeChecks: { ...f.mergeChecks, commands: 'yarn lint\n yarn typecheck ' } })).toEqual({ mergeChecks: { ...mc, commands: ['yarn lint', 'yarn typecheck'] } })
    expect(settingsPatchOf(cfg, { ...f, mergeChecks: EMPTY_MERGE_CHECKS_FORM })).toEqual({ mergeChecks: null })
    const bad = { ...f, mergeChecks: { ...f.mergeChecks, commands: '' } }
    expect(settingsFormProblem(bad)).toContain('默认命令')
    expect(settingsPatchOf(cfg, bad)).toBeUndefined()
    const d = projectSettingsDirty(cfg, { ...f, mergeChecks: EMPTY_MERGE_CHECKS_FORM })
    expect(d.count).toBe(1)
    expect([...d.sections]).toEqual(['merge'])
  })
})
