import { describe, expect, it } from 'vitest'
import { MERGE_CHECK_LIMITS, mergeChecksSection, normalizeMergeChecks, type MergeChecks } from '../../src/shared/mergeChecks'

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
    [{ commands: ['a'], batch: [] }, '批量检查必须是对象'],
    [{ commands: ['a'], batch: { commands: [] } }, '批量检查的命令至少要有一条'],
    [{ commands: ['a'], batch: { commands: ['e2e'], scope: 'x' } }, '未知字段 scope'],
    [{ commands: ['a'], batch: { commands: ['e2e'], when: ['a\nb'] } }, '单行'],
    [{ commands: ['a'], notes: 'x'.repeat(MERGE_CHECK_LIMITS.notes + 1) }, '补充说明超过']
  ])('不合法：%j → %s', (raw, msg) => {
    expect(() => normalizeMergeChecks(raw)).toThrow(msg)
  })
})

describe('批量检查（TK-438）', () => {
  it('规整：命令 / 触发规则逐项 trim，空的触发规则省略，null 视为未设置', () => {
    expect(normalizeMergeChecks({ commands: ['a'], batch: { commands: [' yarn e2e '], when: [' src/renderer/** '] } })?.batch).toEqual({ commands: ['yarn e2e'], when: ['src/renderer/**'] })
    expect(normalizeMergeChecks({ commands: ['a'], batch: { commands: ['yarn e2e'], when: [] } })?.batch).toEqual({ commands: ['yarn e2e'] })
    expect(normalizeMergeChecks({ commands: ['a'], batch: null })).toEqual({ commands: ['a'] })
  })

  it('提示词：reviewer 写明批量合并时只跑一次、失败不打回、用 merge_batch 上报；worker 只要求命中时先在任务分支上跑', () => {
    const mc: MergeChecks = { commands: ['yarn lint'], batch: { commands: ['yarn e2e'], when: ['src/renderer/**'] } }
    const r = mergeChecksSection(mc, 'reviewer')
    expect(r).toContain('**批量检查（一批只跑一次）**')
    expect(r).toContain('`src/renderer/**`')
    expect(r).toContain('失败不打回')
    expect(r).toContain('merge_batch(action="end")')
    expect(r).toContain('yarn e2e')
    const w = mergeChecksSection(mc, 'worker')
    expect(w).toContain('yarn e2e')
    expect(w).toContain('命中触发规则就在任务分支上也跑一遍')
    expect(w).not.toContain('merge_batch')
    expect(mergeChecksSection({ commands: ['a'], batch: { commands: ['e2e'] } }, 'reviewer')).toContain('每个任务都需要跑')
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
})
