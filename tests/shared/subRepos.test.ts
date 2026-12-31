import { describe, expect, it } from 'vitest'
import { applySubRepoEdit, normalizeSubRepos, subReposSection, withFound } from '../../src/shared/subRepos'
import { planProjectUpdate, type ProjectUpdateDeps } from '../../src/main/agentControl/projectUpdate'
import type { ProjectConfig } from '../../src/shared/types'

const norm = (v: unknown): unknown => normalizeSubRepos(v, 'develop')

describe('子仓库列表：校验与规整', () => {
  it('规整路径、去掉与主工作分支同名的分支、按路径排序；空列表 = 没有子仓库', () => {
    expect(norm([{ path: './libs/web/', branch: 'develop' }, { path: 'api', branch: ' next ' }])).toEqual([{ path: 'api', branch: 'next' }, { path: 'libs/web' }])
    expect(norm([])).toBeUndefined()
    expect(norm(null)).toBeUndefined()
  })
  it('越界、绝对路径、.git 里、重复（含只差大小写）、分支不合法：拒绝', () => {
    for (const path of ['../x', 'a/../../x', '/abs', '~/x', '.', '', 'a/.git/b', 'a\\b']) expect(() => norm([{ path }]), path).toThrow()
    expect(() => norm([{ path: 'a' }, { path: './A/' }])).toThrow('重复')
    for (const branch of ['-x', 'a b', 'a..b', 'a.lock', 'a~1', 'x/']) expect(() => norm([{ path: 'a', branch }]), branch).toThrow('工作分支不合法')
  })
})

describe('检查命令、合入方式、远端', () => {
  it('规整；缺省值不写进配置；「不需要检查」和没设置不同', () => {
    expect(norm([{ path: 'a', checks: [' make check ', ''], landing: 'merge', remote: 'origin' }, { path: 'b', checks: 'none', landing: 'rebase', remote: 'up' }, { path: 'c', checks: [] }])).toEqual([
      { path: 'a', checks: ['make check'] },
      { path: 'b', checks: 'none', landing: 'rebase', remote: 'up' },
      { path: 'c' }
    ])
  })
  it('多行命令、未知的合入方式、会被当成参数的远端名：拒绝', () => {
    expect(() => norm([{ path: 'a', checks: ['x\ny'] }])).toThrow('单行')
    expect(() => norm([{ path: 'a', landing: 'squash' }])).toThrow('合入方式')
    expect(() => norm([{ path: 'a', remote: '--upload-pack=x' }])).toThrow('远端不合法')
  })
})

describe('列表怎么改', () => {
  const prev = [{ path: 'api', branch: 'next' }, { path: 'deep/x/lib', manual: true as const }]
  it('扫描结果补全列表：多的加上，能自动找到的不再算手工添加，原有的不去掉', () => {
    expect(withFound([{ path: 'gone' }, { path: 'web', manual: true }], ['web', 'api'])).toEqual([{ path: 'api' }, { path: 'gone' }, { path: 'web' }])
  })
  it('手工添加的可以移除；自动找到的、仓库目录里没有了的都不能直接移除', () => {
    expect(applySubRepoEdit(prev, [{ path: 'api' }], ['api']).list).toEqual([{ path: 'api', branch: 'next' }])
    expect(() => applySubRepoEdit(prev, [{ path: 'deep/x/lib' }], ['api'])).toThrow('只要还在仓库目录里就不能移除')
    expect(() => applySubRepoEdit(prev, [{ path: 'deep/x/lib' }], [])).toThrow('重新扫描')
  })
  it('手工添加、但仓库目录里已经没有的：也只能走重新扫描', () => {
    expect(() => applySubRepoEdit(prev, [{ path: 'api' }], ['api'], ['deep/x/lib'])).toThrow('重新扫描')
  })
  it('来源和原工作分支由 app 维护，不看传进来的；新的手工项要核对', () => {
    expect(applySubRepoEdit(prev, [{ path: 'api', manual: true, branch: 'other', checks: 'none' }, { path: 'web', manual: true }, { path: 'new/a/b' }], ['api', 'web'])).toEqual({
      list: [{ path: 'api', branch: 'next', checks: 'none' }, { path: 'new/a/b', manual: true }, { path: 'web' }],
      fresh: ['new/a/b']
    })
  })
})

describe('提示词', () => {
  it('没有子仓库时为空；写明各仓库的检查、合入方式和待决定的原工作分支', () => {
    expect(subReposSection(undefined, 'develop')).toBe('')
    const s = subReposSection([{ path: 'libs/web', checks: ['make check'], landing: 'rebase' }, { path: 'docs', checks: 'none' }, { path: 'api', branch: 'next' }], 'develop')
    expect(s).toContain('一律和主工作分支同名（`develop`）')
    expect(s).toContain('- `libs/web`：检查：`make check`；按变基合入\n')
    expect(s).toContain('- `docs`：不需要检查\n')
    expect(s).toMatch(/- `api`：还没设检查命令.*（原工作分支 `next`，等用户决定/)
    expect(s).toContain('同名任务分支')
    expect(s).toContain('第一次要改某个子仓库时')
    expect(s).toContain('没改的不用建分支')
    expect(Buffer.byteLength(s)).toBeLessThan(2400)
  })
})

describe('flagship_project_update', () => {
  it('合入后推送工作分支会把代码发到远端，按 R2 确认；关闭等于不设置', () => {
    const plan1 = (over: Partial<ProjectConfig>, pushAfterMerge: boolean): ReturnType<typeof planProjectUpdate> =>
      planProjectUpdate({ project: () => ({ slug: 'demo', name: 'Demo', mainBranch: 'develop', ...over }) as ProjectConfig, hasProfile: () => true, update: async () => undefined }, { pushAfterMerge })
    expect(plan1({}, true)).toMatchObject({ level: 'R2', ops: [{ field: 'pushAfterMerge', before: null, after: true }] })
    expect(plan1({ pushAfterMerge: true }, false)).toMatchObject({ ops: [{ before: true, after: null }] })
    expect(() => plan1({}, false)).toThrow('没有任何改动')
  })
  const plan = (over: Partial<ProjectConfig>, input: Parameters<typeof planProjectUpdate>[1]): ReturnType<typeof planProjectUpdate> =>
    planProjectUpdate({ project: () => ({ slug: 'demo', name: 'Demo', mainBranch: 'develop', ...over }) as ProjectConfig, hasProfile: () => true, update: async () => undefined } satisfies ProjectUpdateDeps, input)
  it('改子仓库会执行命令，要更严格的确认；待决定的原工作分支不算改动', () => {
    expect(plan({}, { subRepos: [{ path: 'libs/web/', checks: ['make check'] }] })).toMatchObject({ level: 'R2', ops: [{ field: 'subRepos', before: null, after: [{ path: 'libs/web', checks: ['make check'] }] }] })
    expect(() => plan({ subRepos: [{ path: 'a', branch: 'next' }] }, { subRepos: [{ path: 'a' }] })).toThrow('没有任何改动')
    expect(() => plan({}, { subRepos: [{ path: '../a' }] })).toThrow('不能超出')
  })
})
