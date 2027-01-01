import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { realNet } from '../../../src/main/git/repoBranch'
import { checkSubRepoAdd, scanSubRepos } from '../../../src/main/project/subRepoList'
import { initSubRepoState, SubRepoRegistry, type SubRepoRegistryDeps } from '../../../src/main/project/subRepoRegistry'
import type { NewEvent } from '../../../src/main/store/eventLog'
import type { SubRepoConfig } from '../../../src/shared/subRepos'
import type { ProjectConfig, Task } from '../../../src/shared/types'

/** 子仓库列表（docs/requirements/multi-repo.md §1）：仓库目录 repo（分支 work），子仓库的远端放在 up/ 下。 */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

let tmp: string
let repo: string
let cfg: ProjectConfig
let events: NewEvent[]
let tasks: Task[]
let saves: number

async function init(dir: string, branch = 'work'): Promise<string> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', branch)
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
  await commit(dir, 'a.txt')
  return dir
}
async function commit(dir: string, file: string): Promise<void> {
  await writeFile(join(dir, file), `${file}\n`)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
}
const deps = (): SubRepoRegistryDeps => ({
  git: realGit(),
  net: realNet(realGit()),
  cfg: () => cfg,
  dir: join(tmp, 'data'),
  save: async (edit) => {
    saves++
    const list = edit(cfg.subRepos ?? [])
    cfg = { ...cfg, subRepos: list.length > 0 ? list : undefined }
  },
  tasks: async () => tasks,
  dirs: async () => [{ name: 'W-M-1', dir: join(tmp, 'wts/worker-1'), session: 'demo-worker-1' }],
  checkDirs: async () => [],
  sync: async () => undefined,
  appendEvent: async (e) => events.push(e),
  appActor: 'flagship'
})
/** 每次都新建：相当于重新打开项目 */
const reg = (): SubRepoRegistry => new SubRepoRegistry(deps())
const paths = (): string[] => (cfg.subRepos ?? []).map((r) => r.path)
const texts = (): string => events.map((e) => e.text).join('\n')

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'flagship-registry-')))
  repo = await init(join(tmp, 'repo'))
  await mkdir(join(tmp, 'data'))
  events = []
  tasks = []
  saves = 0
  cfg = { slug: 'demo', name: 'Demo', repoPath: repo, mainBranch: 'work', goal: '', worktreeRoot: join(tmp, 'wts'), sessions: [] }
})

describe('扫描与手工添加', () => {
  it('以仓库目录为准向下两层；submodule、主仓库自己的 worktree、worktree 根目录里的不算', async () => {
    await init(join(repo, 'libs/web'))
    await init(join(repo, 'api'))
    await init(join(repo, 'deep/x/lib'))
    await init(join(repo, 'libs/mod'))
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(join(repo, 'libs/mod'), 'rev-parse', 'HEAD')},libs/mod`)
    git(repo, 'worktree', 'add', '-q', '-b', 'side', join(repo, 'side'))
    await init(join(repo, 'wts/one'))
    expect(await scanSubRepos(realGit(), { root: repo, worktreeRoot: join(repo, 'wts') })).toEqual(['api', 'libs/web'])
  })

  it('手工添加：每种不符合都写明原因；绝对路径和相对路径都可以', async () => {
    await init(join(repo, 'deep/x/lib'))
    await init(join(repo, 'libs/mod'))
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(join(repo, 'libs/mod'), 'rev-parse', 'HEAD')},libs/mod`)
    await mkdir(join(repo, 'plain'))
    git(repo, 'worktree', 'add', '-q', '-b', 'side', join(repo, 'side'))
    await init(join(tmp, 'outside'))
    await symlink(join(tmp, 'outside'), join(repo, 'link'))
    await init(join(repo, 'wts/one'))
    const add = (input: string, listed: string[] = []): ReturnType<typeof checkSubRepoAdd> => checkSubRepoAdd(realGit(), { root: repo, worktreeRoot: join(repo, 'wts') }, input, listed)
    expect(await add('deep/x/lib/')).toEqual({ ok: true, path: 'deep/x/lib' })
    expect(await add(join(repo, 'deep/x/lib'))).toEqual({ ok: true, path: 'deep/x/lib' })
    for (const [input, why] of [
      ['', '请选择'], ['nope', '目录不存在'], ['.', '主仓库本身'], ['../outside', '不在仓库目录里面'], ['link', '不在仓库目录里面'],
      ['plain', '不是独立的 git 仓库'], ['libs/mod', 'submodule'], ['side', '主仓库自己的 worktree'], ['wts/one', 'worktree 根目录里']
    ] as const) expect(await add(input), input).toEqual({ ok: false, reason: expect.stringContaining(why) as string })
    expect(await add('deep/x/lib', ['Deep/X/lib'])).toEqual({ ok: false, reason: expect.stringContaining('已经在列表里') as string })
  })
})

describe('旧配置转换', () => {
  it('没勾选的也带上，找不到的当作手工添加，原工作分支留着等决定；重复打开不再转换', async () => {
    const web = await init(join(repo, 'libs/web'))
    git(web, 'branch', 'next')
    await init(join(repo, 'api'))
    await init(join(repo, 'deep/x/lib'))
    cfg = { ...cfg, subRepos: [{ path: 'deep/x/lib' }, { path: 'libs/web', branch: 'next' }] }
    await reg().open()
    const want: SubRepoConfig[] = [{ path: 'api' }, { path: 'deep/x/lib', manual: true }, { path: 'libs/web', branch: 'next' }]
    expect(cfg.subRepos).toEqual(want)
    expect(texts()).toContain('这次加入：`api`')
    expect(texts()).toContain('`libs/web`：`next`')
    // 每个都查过
    const v = await reg().view()
    expect(v.repos.map((r) => r.branch?.state)).toEqual(['use-local', 'use-local', 'use-local'])

    const [n, m] = [saves, events.length]
    await reg().open()
    expect([saves, events.length]).toEqual([n, m])
    expect(cfg.subRepos).toEqual(want)
  })

  it('没有子仓库：不改配置、不提示', async () => {
    await reg().open()
    expect([cfg.subRepos, saves, events]).toEqual([undefined, 0, []])
  })

  it('仓库目录读不了时不转换，下次再来', async () => {
    cfg = { ...cfg, repoPath: join(tmp, 'nope'), subRepos: [{ path: 'api' }] }
    await expect(reg().open()).rejects.toThrow('读不了仓库目录')
    expect(existsSync(join(tmp, 'data/sub-repos-state.json'))).toBe(false)
  })

  it('原工作分支：列出还不在同名分支里的提交；从它建出同名分支，或直接改用；原分支不动，决定前不能合并', async () => {
    const web = await init(join(repo, 'libs/web'), 'next')
    const api = await init(join(repo, 'api'))
    git(api, 'switch', '-q', '-c', 'next')
    await commit(api, 'extra.txt')
    const tips = [web, api].map((d) => git(d, 'rev-parse', 'next'))
    cfg = { ...cfg, subRepos: [{ path: 'api', branch: 'next' }, { path: 'libs/web', branch: 'next' }] }
    const r = reg()
    await r.open()
    expect(await r.blocked('api')).toContain('等用户')
    const [a, w] = (await r.view()).repos
    expect(a?.legacy).toMatchObject({ branch: 'next', targetExists: true, comparedTo: 'work', total: 1, commits: [expect.stringContaining('add extra.txt')] })
    expect(w?.legacy).toMatchObject({ targetExists: false, total: 1 })
    // 同名分支已经有了：不能再从原分支建
    await expect(r.decideLegacy('api', true)).rejects.toThrow('没有建出 work')
    await r.decideLegacy('api', false)
    await r.decideLegacy('libs/web', true)
    expect(cfg.subRepos).toEqual([{ path: 'api' }, { path: 'libs/web' }])
    expect(git(web, 'rev-parse', 'work')).toBe(tips[1 - 1])
    expect([web, api].map((d) => git(d, 'rev-parse', 'next'))).toEqual(tips)
    expect(await r.blocked('api')).toBeUndefined()
    expect(await r.blocked('libs/web')).toBeUndefined()
  })
})

describe('增减', () => {
  it('打开项目只提示、不改列表，同样的增减只说一次；重新扫描才加进来并查远端', async () => {
    await reg().open()
    const up = await init(join(tmp, 'up'))
    const web = await init(join(repo, 'libs/web'), 'trunk')
    git(web, 'remote', 'add', 'origin', up)
    await reg().open()
    await reg().open()
    expect(events).toHaveLength(1)
    expect(texts()).toContain('多了 `libs/web`')
    expect(paths()).toEqual([])
    const r = reg()
    expect(await r.rescan()).toEqual({ added: ['libs/web'], gone: [] })
    expect(paths()).toEqual(['libs/web'])
    expect(git(web, 'rev-parse', 'work')).toBe(git(up, 'rev-parse', 'work'))
  })

  it('少了的：列出改过它的未完成任务和还有它的目录；确认后只移出列表，不删文件；又出现了的不移', async () => {
    await init(join(repo, 'libs/web'))
    await init(join(repo, 'api'))
    const r = reg()
    await r.open()
    // worker 会话目录里是一份独立克隆，任务分支上有新提交
    const mine = await init(join(tmp, 'wts/worker-1/libs/web'))
    git(mine, 'switch', '-q', '-c', 'task/TK-1-item')
    await commit(mine, 'b.txt')
    const t = (id: string, o: Partial<Task>): Task => ({ id, title: `任务 ${id}`, status: 'in_progress', ...o }) as Task
    tasks = [
      t('TK-1', { branch: 'task/TK-1-item' }),
      t('TK-2', { status: 'review', subRepoChanges: [{ path: 'libs/web', branch: 'work', commit: 'x' }] }),
      t('TK-3', { status: 'merged', subRepoChanges: [{ path: 'libs/web', branch: 'work', commit: 'x' }] }),
      t('TK-4', { branch: 'task/TK-4-other' })
    ]
    await rm(join(repo, 'libs/web'), { recursive: true })
    expect((await r.view()).repos.map((x) => x.gone)).toEqual([false, true])
    const { gone } = await r.rescan()
    expect(gone).toEqual([{ path: 'libs/web', tasks: [{ id: 'TK-1', title: '任务 TK-1' }, { id: 'TK-2', title: '任务 TK-2' }], dirs: ['W-M-1'], unknown: [] }])
    expect(paths()).toEqual(['api', 'libs/web']) // 确认之前不动
    // 会话目录里的是从本体建出来的 worktree、本体不在了：读不了要写明，不当作没人改过
    await rm(join(mine, '.git'), { recursive: true })
    await writeFile(join(mine, '.git'), `gitdir: ${join(repo, 'libs/web/.git/worktrees/web')}\n`)
    expect((await r.rescan()).gone[0]).toMatchObject({ tasks: [{ id: 'TK-2' }], unknown: [expect.stringContaining('没法确认') as string] })
    await expect(r.removeGone(['api'])).rejects.toThrow('还在仓库目录里')
    await r.removeGone(['libs/web'])
    expect(paths()).toEqual(['api'])
    expect(existsSync(join(mine, 'b.txt'))).toBe(true)
  })
})

describe('远端检查的结果', () => {
  it('连不上：改了它的任务不能合并；按上次拉取的结果继续后放行；恢复后可以重试', async () => {
    const up = await init(join(tmp, 'up'))
    const web = await init(join(repo, 'libs/web'), 'trunk')
    git(web, 'remote', 'add', 'origin', up)
    git(web, 'fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/work:refs/remotes/origin/work')
    await rename(up, `${up}-gone`)
    const r = reg()
    await r.open()
    expect(texts()).toContain('连不上远端 origin')
    expect(await r.blocked('libs/web')).toContain('连不上远端 origin')
    await r.retry('libs/web', { lastFetch: true })
    expect(await r.blocked('libs/web')).toBeUndefined()
    expect(git(web, 'rev-parse', 'work')).toBe(git(web, 'rev-parse', 'refs/remotes/origin/work'))
    await rename(`${up}-gone`, up)
    await r.retry('libs/web', {})
    expect((await r.view()).repos[0]?.branch).toMatchObject({ state: 'use-local', ahead: 0, behind: 0 })
  })

  it('两边各有新提交：用户处理好以后不用联网也放行；没有 origin 时选了远端才查', async () => {
    const up = await init(join(tmp, 'up'))
    const web = await init(join(repo, 'libs/web'), 'trunk')
    git(web, 'remote', 'add', 'backup', up)
    const r = reg()
    await r.open()
    expect(await r.blocked('libs/web')).toContain('没有 origin')
    git(web, 'branch', 'work')
    await commit(web, 'mine.txt')
    git(web, 'switch', '-q', 'work')
    await commit(web, 'local.txt')
    git(up, 'reset', '-q', '--hard', git(web, 'rev-parse', 'work~1'))
    await commit(up, 'theirs.txt')
    await r.retry('libs/web', { remote: 'backup' })
    expect(cfg.subRepos).toEqual([{ path: 'libs/web', remote: 'backup' }])
    expect(await r.blocked('libs/web')).toContain('各有新提交')
    git(web, 'merge', '-q', '-m', 'merge', 'refs/remotes/backup/work')
    expect(await r.blocked('libs/web')).toBeUndefined()
  })

  it('新项目：打开时查一遍，选过按上次拉取的结果继续的不联网；不再转换', async () => {
    const web = await init(join(repo, 'libs/web'), 'trunk')
    git(web, 'remote', 'add', 'origin', join(tmp, 'nowhere'))
    cfg = { ...cfg, subRepos: [{ path: 'libs/web' }] }
    await initSubRepoState(join(tmp, 'data'), cfg.subRepos, ['libs/web'])
    const r = reg()
    expect(await r.blocked('libs/web')).toContain('还没检查过')
    await r.open()
    expect(saves).toBe(0)
    expect((await r.view()).repos[0]?.branch).toMatchObject({ state: 'none', fromLastFetch: true })
  })
})

describe('设置里改列表', () => {
  it('新的手工项先核对；不合法不能保存；新增和换了远端的才重新检查', async () => {
    await init(join(repo, 'api'))
    await init(join(repo, 'deep/x/lib'))
    cfg = { ...cfg, subRepos: [{ path: 'api' }] }
    const r = reg()
    expect(await r.planEdit([{ path: 'api', checks: 'none' }, { path: 'deep/x/lib' }])).toEqual({ list: [{ path: 'api', checks: 'none' }, { path: 'deep/x/lib', manual: true }], recheck: ['deep/x/lib'] })
    expect((await r.planEdit([{ path: 'api', remote: 'backup' }])).recheck).toEqual(['api'])
    await expect(r.planEdit([{ path: 'api' }, { path: 'deep/x' }])).rejects.toThrow('不能添加子仓库：deep/x 不是独立的 git 仓库')
    await expect(r.planEdit([])).rejects.toThrow('不能移除')
  })

  it('手工添加的：目录还在可以直接移除；已经不在的保存时拦下，走重新扫描', async () => {
    await init(join(repo, 'deep/x/lib'))
    cfg = { ...cfg, subRepos: [{ path: 'deep/x/lib', manual: true }] }
    const r = reg()
    expect((await r.planEdit([])).list ?? []).toEqual([])
    await rm(join(repo, 'deep/x/lib'), { recursive: true })
    await expect(r.planEdit([])).rejects.toThrow('重新扫描')
    // 留着它、改别的不受影响
    expect((await r.planEdit([{ path: 'deep/x/lib', checks: 'none' }])).list).toEqual([{ path: 'deep/x/lib', manual: true, checks: 'none' }])
  })
})
