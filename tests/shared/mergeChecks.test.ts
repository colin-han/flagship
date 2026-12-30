import { describe, expect, it } from 'vitest'
import { MERGE_CHECK_LIMITS, mergeChecksSection, migrateStressChecks, normalizeMergeChecks, type MergeChecks } from '../../src/shared/mergeChecks'

const full: MergeChecks = {
  commands: ['yarn install --immutable', 'yarn lint', 'yarn test'],
  tiers: [{ name: 'docs-only', when: ['docs/**', '**/*.md'], commands: ['yarn lint'] }],
  notes: '改了 src/renderer/** 时再跑 `yarn e2e`'
}

describe('normalizeMergeChecks', () => {
  it('未设置返回 undefined；合法值逐项 trim，空的 tiers / 空白 notes 省略', () => {
    expect(normalizeMergeChecks(undefined)).toBeUndefined()
    expect(normalizeMergeChecks(null)).toBeUndefined()
    expect(normalizeMergeChecks({ commands: ['  yarn lint '], tiers: [], notes: '  ' })).toEqual({ commands: ['yarn lint'] })
    expect(normalizeMergeChecks({ ...full, tiers: [{ name: ' docs ', when: [' docs/** '], commands: [] }] })).toEqual({
      commands: full.commands,
      tiers: [{ name: 'docs', when: ['docs/**'], commands: [] }],
      notes: full.notes
    })
  })

  it('分档缺 commands 视为空（这一档不跑检查）', () => {
    expect(normalizeMergeChecks({ commands: ['a'], tiers: [{ name: 'docs', when: ['docs/**'] }] })?.tiers?.[0]?.commands).toEqual([])
  })

  it.each([
    [[], '必须是对象'],
    [{}, '默认命令必须是字符串数组'],
    [{ commands: [] }, '至少要有一条'],
    [{ commands: ['a', '  '] }, '第 2 条为空'],
    [{ commands: ['a\nb'] }, '单行'],
    [{ commands: [1] }, '必须是字符串'],
    [{ commands: ['x'.repeat(MERGE_CHECK_LIMITS.commandLength + 1)] }, '超过'],
    [{ commands: Array.from({ length: MERGE_CHECK_LIMITS.commands + 1 }, () => 'a') }, '最多'],
    [{ commands: ['a'], extra: 1 }, '未知字段 extra'],
    [{ commands: ['a'], tiers: {} }, '分档必须是数组'],
    [{ commands: ['a'], tiers: [{ name: '', when: ['x'], commands: [] }] }, '缺少名称'],
    [{ commands: ['a'], tiers: [{ name: 't', when: [], commands: [] }] }, '匹配规则至少要有一条'],
    [{ commands: ['a'], tiers: [{ name: 't', when: ['x'], commands: [], other: 1 }] }, '未知字段 other'],
    [{ commands: ['a'], tiers: [{ name: 'Docs', when: ['x'] }, { name: 'docs', when: ['y'] }] }, '名称重复'],
    [{ commands: ['a'], notes: 1 }, '补充说明必须是字符串'],
    [{ commands: ['a'], full: [] }, '全量测试必须是对象'],
    [{ commands: ['a'], full: { commands: [] } }, '全量测试的命令至少要有一条'],
    [{ commands: ['a'], full: { commands: [{ run: 'e2e' }], when: ['x'] } }, '未知字段 when'],
    [{ commands: ['a'], full: { commands: ['e2e'] } }, '第 1 条命令必须是对象'],
    [{ commands: ['a'], full: { commands: [{ run: 'e2e', retry: 'e2e' }] } }, '重跑命令里要有 {files}'],
    [{ commands: ['a'], full: { commands: [{ run: 'e2e', retry: 'e2e "{files}"' }] } }, '不能写在引号里'],
    [{ commands: ['a'], full: { commands: [{ run: 'e2e' }], nightlyAt: '8:00' } }, 'HH:mm'],
    [{ commands: ['a'], full: { commands: [{ run: 'e2e' }], nightly: 'yes' } }, '必须是 true 或 false'],
    [{ commands: ['a'], notes: 'x'.repeat(MERGE_CHECK_LIMITS.notes + 1) }, '补充说明超过']
  ])('不合法：%j → %s', (raw, msg) => {
    expect(() => normalizeMergeChecks(raw)).toThrow(msg)
  })
})

describe('全量测试', () => {
  it('规整：逐项 trim；默认时间和关闭的开关省略；null 视为未设置；可以只设全量测试', () => {
    expect(normalizeMergeChecks({ commands: ['a'], full: { commands: [{ run: ' yarn e2e ', retry: '' }], nightly: false, nightlyAt: '20:00' } })?.full).toEqual({ commands: [{ run: 'yarn e2e' }] })
    expect(normalizeMergeChecks({ commands: ['a'], full: { commands: [{ run: 'a', retry: ' a {files} ' }], nightly: true, nightlyAt: '21:30' } })?.full).toEqual({ commands: [{ run: 'a', retry: 'a {files}' }], nightly: true, nightlyAt: '21:30' })
    expect(normalizeMergeChecks({ commands: ['a'], full: null })).toEqual({ commands: ['a'] })
    expect(normalizeMergeChecks({ full: { commands: [{ run: 'a' }] } })).toEqual({ commands: [], full: { commands: [{ run: 'a' }] } })
  })

  it('旧配置的压力段：命令原样带过来，每晚运行关闭；已有全量测试时只去掉旧字段', () => {
    expect(normalizeMergeChecks({ commands: ['a'], stress: { commands: ['yarn slow', 'yarn e2e'] } })).toEqual({ commands: ['a'], full: { commands: [{ run: 'yarn slow' }, { run: 'yarn e2e' }] } })
    expect(migrateStressChecks({ commands: ['a'], stress: { commands: ['old'] }, full: { commands: [{ run: 'new' }] } })).toEqual({ commands: ['a'], full: { commands: [{ run: 'new' }] } })
    expect(migrateStressChecks({ commands: ['a'], stress: null })).toEqual({ commands: ['a'] })
    expect(migrateStressChecks({ commands: ['a'] })).toBeUndefined()
  })

  it('由 app 执行，不进提示词', () => {
    const mc: MergeChecks = { commands: ['yarn lint'], full: { commands: [{ run: 'yarn e2e' }] } }
    for (const who of ['reviewer', 'worker'] as const) expect(mergeChecksSection(mc, who)).not.toContain('yarn e2e')
  })
})

describe('合并前验证', () => {
  const verify = { enabled: true, required: ['yarn lint'], groups: [{ name: '单元', files: ['tests/**'], run: 'yarn vitest run {files}' }] }

  it('规整：关闭的开关省略；没有命令、没有 {files}、重名、槽位不对都报错', () => {
    expect(normalizeMergeChecks({ commands: ['a'], verify: { ...verify, enabled: false, reference: ' ' + 'list' } })?.verify).toEqual({ required: verify.required, groups: verify.groups, reference: 'list' })
    const bad = (v: object): (() => unknown) => () => normalizeMergeChecks({ commands: ['a'], verify: { ...verify, ...v } })
    expect(bad({ required: [] })).toThrow('至少要有一条')
    expect(bad({ groups: [] })).toThrow('至少要有一组测试')
    expect(bad({ groups: [{ ...verify.groups[0], run: 'yarn test' }] })).toThrow('{files}')
    expect(bad({ groups: [{ ...verify.groups[0], run: "yarn test '{files}'" }] })).toThrow('引号')
    expect(bad({ groups: [verify.groups[0], verify.groups[0]] })).toThrow('重名')
    expect(bad({ slot: 'nope' })).toThrow('槽位')
    expect(() => normalizeMergeChecks({ commands: [], verify })).toThrow('至少要有一条') // 没验证成时要靠完整检查
  })

  it('打开后 worker 提交前只跑必跑命令和相关测试；没打开、不是 app 合并时提示词不变', () => {
    const mc: MergeChecks = { ...full, verify }
    const on = mergeChecksSection(mc, 'worker', true)
    expect(on).toContain('合并前验证')
    expect(on).toContain('不用跑下面的默认档')
    for (const [m, byApp] of [[mc, false], [{ ...full, verify: { ...verify, enabled: false } }, true]] as const) expect(mergeChecksSection(m, 'worker', byApp)).toBe(mergeChecksSection(full, 'worker', byApp))
    expect(mergeChecksSection(mc, 'reviewer')).toBe(mergeChecksSection(full, 'reviewer'))
  })
})

describe('mergeChecksSection', () => {
  it('未设置：reviewer 回退读 CLAUDE.md，仍没有就只合并并在 note 注明；worker 先按 CLAUDE.md 自检', () => {
    const r = mergeChecksSection(undefined, 'reviewer')
    expect(r).toContain('## 合并前检查（项目设置）')
    expect(r).toContain('未声明')
    expect(r).toContain('合并前必须通过的检查')
    expect(r).toContain('只做合并、不跑检查')
    expect(r).toContain('merge_result')
    const w = mergeChecksSection(undefined, 'worker')
    expect(w).toContain('未声明')
    expect(w).toContain('合并前必须通过的检查')
    expect(w).not.toContain('merge_result')
  })

  it('只有默认命令：按顺序列出，不出现分档说明', () => {
    const out = mergeChecksSection({ commands: ['yarn lint', 'yarn test'] }, 'reviewer')
    expect(out).toContain('```\nyarn lint\nyarn test\n```')
    expect(out).toContain('以本节为准')
    expect(out).not.toContain('怎么选档')
    expect(out).not.toContain('未声明')
  })

  it('带分档与说明：列出选档规则、各档 glob 与命令、默认档、补充说明', () => {
    const out = mergeChecksSection(full, 'reviewer')
    expect(out).toContain('怎么选档')
    expect(out).toContain('git diff --name-only')
    expect(out).toContain('分档「docs-only」')
    expect(out).toContain('`docs/**`、`**/*.md`')
    expect(out).toContain('**默认档**')
    expect(out).toContain('yarn install --immutable\nyarn lint\nyarn test')
    expect(out).toContain('**补充说明**')
    expect(out).toContain(full.notes)
    expect(out.indexOf('分档「docs-only」')).toBeLessThan(out.indexOf('**默认档**'))
  })

  it('空命令的分档写明不跑检查；worker 版提示提交前先跑', () => {
    const out = mergeChecksSection({ commands: ['a'], tiers: [{ name: 'docs', when: ['docs/**'], commands: [] }] }, 'worker')
    expect(out).toContain('不跑检查，直接合并')
    expect(out).toContain('merge_request')
    expect(out).toContain('任务分支')
  })

  it('命令里有反引号时代码块围栏加长，不会提前闭合', () => {
    const out = mergeChecksSection({ commands: ['echo ```x```'] }, 'reviewer')
    expect(out).toContain('````\necho ```x```\n````')
  })

  it('直改检查（D-122）：可以单独设置，合并前检查仍按没设置处理，不进提示词', () => {
    const mc = normalizeMergeChecks({ commands: [], quick: { commands: [' yarn lint {files} '], testCommand: ' yarn vitest run {files} ', testFiles: ['spec/**'] } })
    expect(mc).toEqual({ commands: [], quick: { commands: ['yarn lint {files}'], testCommand: 'yarn vitest run {files}', testFiles: ['spec/**'] } })
    expect(mergeChecksSection(mc, 'reviewer')).toBe(mergeChecksSection(undefined, 'reviewer'))
    expect(mergeChecksSection({ ...full, ...(mc?.quick ? { quick: mc.quick } : {}) }, 'worker')).toBe(mergeChecksSection(full, 'worker'))
    expect(normalizeMergeChecks({ commands: ['a'], quick: { commands: [], testCommand: ' ' } })).toEqual({ commands: ['a'] })
  })

  it.each([
    [{ commands: [], notes: 'x', quick: { testCommand: 'a' } }, '至少要有一条'],
    [{ commands: ['a'], quick: { testCommand: 'run "{files}"' } }, '不能写在引号里'],
    [{ commands: ['a'], quick: { testCommand: 'a\nb' } }, '单行'],
    [{ commands: ['a'], quick: { other: 1 } }, '未知字段 other']
  ])('直改检查不合法：%j → %s', (raw, msg) => {
    expect(() => normalizeMergeChecks(raw)).toThrow(msg)
  })
})
