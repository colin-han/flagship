import { describe, expect, it } from 'vitest'
import { normalizeSubRepos, subReposSection } from '../../src/shared/subRepos'
import { planProjectUpdate, type ProjectUpdateDeps } from '../../src/main/agentControl/projectUpdate'
import type { ProjectConfig } from '../../src/shared/types'

const norm = (v: unknown): unknown => normalizeSubRepos(v, 'develop')

describe('登记的子仓库：校验与规整', () => {
  it('规整路径、去掉与主工作分支同名的分支、按路径排序；空列表 = 没有登记', () => {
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

describe('提示词', () => {
  it('没有登记时为空；登记后 worker 与 reviewer 各写各的', () => {
    expect(subReposSection(undefined, 'worker', 'develop')).toBe('')
    const repos = [{ path: 'libs/web' }, { path: 'api', branch: 'next' }]
    const w = subReposSection(repos, 'worker', 'develop')
    const r = subReposSection(repos, 'reviewer', 'develop')
    for (const s of [w, r]) {
      expect(s).toContain('`libs/web`（工作分支 `develop`）')
      expect(s).toContain('`api`（工作分支 `next`）')
      expect(Buffer.byteLength(s)).toBeLessThan(1800)
    }
    expect(w).toContain('同名任务分支')
    expect(r).toContain('先合子仓库，后登记')
    expect(r).toContain('subRepoWaiver')
  })
})

describe('flagship_project_update', () => {
  const plan = (over: Partial<ProjectConfig>, input: Parameters<typeof planProjectUpdate>[1]): ReturnType<typeof planProjectUpdate> =>
    planProjectUpdate({ project: () => ({ slug: 'demo', name: 'Demo', mainBranch: 'develop', ...over }) as ProjectConfig, hasProfile: () => true, update: async () => undefined } satisfies ProjectUpdateDeps, input)
  it('登记生成一项待确认的改动；与「app 自动合并」互斥，两边都写明原因', () => {
    expect(plan({}, { subRepos: [{ path: 'libs/web/' }] })).toMatchObject({ level: 'R1', ops: [{ field: 'subRepos', before: null, after: [{ path: 'libs/web' }] }] })
    expect(() => plan({ appMerge: true }, { subRepos: [{ path: 'a' }] })).toThrow('不能登记子仓库')
    expect(() => plan({ subRepos: [{ path: 'a' }] }, { appMerge: true })).toThrow('不能打开「app 自动合并」')
    expect(plan({ appMerge: true }, { appMerge: null, subRepos: [{ path: 'a' }] }).ops).toHaveLength(2)
    expect(() => plan({}, { subRepos: [{ path: '../a' }] })).toThrow('不能超出')
  })
})
