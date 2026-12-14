import { describe, expect, it } from 'vitest'
import { MAX_DRAFT_ITEMS, applyDraftOp, draftBlockReason, draftSummary, emptyDraft, seedOfDraft, validateSeed, type SetupDraft } from '../../src/shared/setupDraft'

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
})
