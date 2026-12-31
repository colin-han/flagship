import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { ARTIFACT_LOCK, realGit, RELEASE_LOCK } from '../../../src/main/artifacts/artifactGit'
import { landReviewedCommit } from '../../../src/main/git/reviewLanding'
import { MergeDeferTracker, type PendingLanding } from '../../../src/main/project/mergeNotice'
import { DirGate } from '../../../src/main/git/dirGate'
import { SubRepoService, type SubRepoServiceDeps } from '../../../src/main/project/subRepoService'
import type { NewEvent } from '../../../src/main/store/eventLog'
import type { ProjectConfig, SessionConfig, Task } from '../../../src/shared/types'
import type { SubRepoChange } from '../../../src/shared/subRepos'
import { both, it } from '../../helpers/realGit'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'

vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

/**
 * 多仓库项目的合入核对（docs/requirements/multi-repo.md）。
 * 主仓库 repo（检出 develop，也是主工作目录），子仓库 libs/web 本体在里面；worker 与 reviewer 的目录里是它的 worktree。
 */
const BRANCH = 'task/TK-1-item'
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

let tmp: string
let repo: string
let worker: string
let cfg: ProjectConfig
let events: NewEvent[]
let svc: SubRepoService

async function init(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'develop')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
}
async function commit(dir: string, file: string, text = file): Promise<string> {
  await mkdir(dirname(join(dir, file)), { recursive: true })
  await writeFile(join(dir, file), `${text}\n`)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
  return git(dir, 'rev-parse', 'HEAD')
}
const web = (root: string): string => join(root, 'libs/web')
const session = (role: string): SessionConfig => ({ role, model: 'm', modelProvider: 'claude-official', cwd: 'worktree' }) as SessionConfig
const task = (o: Partial<Task> = {}): Task => ({ id: 'TK-1', status: 'review', branch: BRANCH, assignee: 'demo-worker-1', ...o }) as Task
const collect = (): Promise<SubRepoChange[] | undefined> => svc.collect(task(), 'demo-worker-1')

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'flagship-subrepo-')))
  repo = join(tmp, 'repo')
  worker = join(tmp, 'wts', 'worker-1')
  events = []
  await init(repo)
  await commit(repo, '.gitignore', 'libs/')
  await init(web(repo))
  await commit(web(repo), 'a.txt')
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worker)
  await mkdir(join(worker, 'libs'), { recursive: true })
  git(web(repo), 'worktree', 'add', '-q', '--detach', web(worker), 'develop')
  await mkdir(join(tmp, 'data'), { recursive: true })
  cfg = { slug: 'demo', name: 'Demo', repoPath: repo, mainBranch: 'develop', goal: '', worktreeRoot: join(tmp, 'wts'), subRepos: [{ path: 'libs/web' }], sessions: [session('worker-1')] }
  svc = new SubRepoService(deps())
})
const deps = (): SubRepoServiceDeps => ({
  gate: new DirGate(),
  cfg: () => cfg,
  dir: join(tmp, 'data'),
  git: realGit(),
  mainDir: async () => repo,
  sessionDir: async (s) => join(tmp, 'wts', s.role),
  sessionOf: (name) => cfg.sessions.find((s) => `demo-${s.role}` === name),
  lock: (fn) => fn(),
  appendEvent: async (e) => events.push(e),
  appActor: 'flagship'
})
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

/** worker 在子仓库的任务分支上提交 */
async function change(file = 'b.txt'): Promise<string> {
  if (git(web(worker), 'branch', '--show-current') !== BRANCH) git(web(worker), 'switch', '-q', '-c', BRANCH)
  return commit(web(worker), file)
}

function tracker(changes: () => SubRepoChange[]): { t: MergeDeferTracker; landed: string[]; told: string[] } {
  const landed: string[] = []
  const told: string[] = []
  const deps = { git: realGit(), exists: async (p: string) => existsSync(p), now: () => 1_000_000 }
  const t = new MergeDeferTracker({
    ...deps,
    setTimer: () => 0,
    clearTimer: () => undefined,
    repo: () => ({ path: repo, mainBranch: 'develop' }),
    taskStatus: async () => 'review',
    notifyReviewer: (_k, text) => void told.push(text),
    notifyArchitect: () => undefined,
    land: (c) => landReviewedCommit(repo, 'develop', c, deps),
    gate: (id) => svc.gate(task({ id, subRepoChanges: changes() })),
    onLanded: async (id) => void landed.push(id)
  })
  return { t, landed, told }
}

describe('漏合一个仓库', () => {
  both('主仓库不快进并写明缺哪个；补上后通过', async () => {
    const main = git(repo, 'rev-parse', 'develop')
    const tip = await change()
    const head = await commit(worker, 'main.txt')
    const changes = await collect()
    expect(changes).toEqual([{ path: 'libs/web', branch: 'develop', commit: tip }])
    const { t } = tracker(() => changes ?? [])
    const landing: PendingLanding = { commit: head, actor: 'demo-reviewer' }

    const refused = await t.landOrDefer('TK-1', landing)
    expect(refused).toMatchObject({ kind: 'invalid' })
    expect('message' in refused && refused.message).toContain('`libs/web`：提交')
    expect(git(repo, 'rev-parse', 'develop')).toBe(main)

    git(web(repo), 'merge', '-q', '--no-ff', '-m', 'merge', BRANCH)
    expect(await t.landOrDefer('TK-1', landing)).toMatchObject({ kind: 'landed', commit: head })
    expect(git(repo, 'rev-parse', 'develop')).toBe(head)
  })
})

describe('请求合并时记录改动', () => {
  it('没改过：空记录；没登记的项目：不查也不记', async () => {
    expect(await collect()).toEqual([])
    cfg = { ...cfg, subRepos: undefined }
    await rm(web(worker), { recursive: true })
    expect(await collect()).toBeUndefined()
  })

  it('重新请求时记的是最新提交；已经合入的不再记', async () => {
    const first = await change()
    const second = await change('c.txt')
    expect(second).not.toBe(first)
    expect(await collect()).toEqual([{ path: 'libs/web', branch: 'develop', commit: second }])
    git(web(repo), 'merge', '-q', '--no-ff', '-m', 'merge', BRANCH)
    expect(await collect()).toEqual([])
  })

  it('没提交的改动（含没跟踪的文件）：拒绝，写明文件与该提交到哪个分支', async () => {
    await writeFile(join(web(worker), 'new.txt'), 'x\n')
    await expect(collect()).rejects.toThrow(/`libs\/web`：有 1 个文件的改动没提交（new\.txt）.*任务分支 `task\/TK-1-item`/)
  })

  it('新提交在别的分支或游离状态：拒绝，写明现在在哪', async () => {
    git(web(worker), 'switch', '-q', '-c', 'other')
    await commit(web(worker), 'b.txt')
    await expect(collect()).rejects.toThrow('有新提交不在任务分支 `task/TK-1-item`上：现在是分支 `other`')
    git(web(worker), 'switch', '-q', '--detach')
    await expect(collect()).rejects.toThrow('现在是游离状态')
  })

  it('任务分支有提交、但人停在另一个有新提交的分支上：也拒绝', async () => {
    await change()
    git(web(worker), 'switch', '-q', '-c', 'other')
    await commit(web(worker), 'c.txt')
    await expect(collect()).rejects.toThrow('现在是分支 `other`')
  })

  it('没有本地工作分支：没改就放行；改了的和远端默认分支比，记下提交', async () => {
    const start = git(web(repo), 'rev-parse', 'develop')
    git(web(repo), 'update-ref', 'refs/remotes/origin/main', start)
    git(web(repo), 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    cfg = { ...cfg, mainBranch: 'trunk' }
    expect(await collect()).toEqual([])
    const tip = await change()
    const changes = await collect()
    expect(changes).toEqual([{ path: 'libs/web', branch: 'trunk', commit: tip }])
    // 工作分支还没建出来：是没合入，不是查不了
    expect(await svc.view(task({ subRepoChanges: changes }))).toMatchObject([{ state: 'missing' }])
    expect(await svc.gate(task({ subRepoChanges: changes }))).toContain('工作分支 trunk 还没建')
  })

  it('起点算不出来：没改就放行，改了的拒绝并写明原因', async () => {
    cfg = { ...cfg, mainBranch: 'trunk' }
    expect(await collect()).toEqual([])
    await change()
    await expect(collect()).rejects.toThrow('没有本地工作分支 trunk，也找不到 origin 的默认分支')
  })

  it('停在拉取来的提交上、工作分支还落后：不算改过', async () => {
    const tip = await commit(web(worker), 'pulled.txt')
    await expect(collect()).rejects.toThrow('有新提交不在任务分支')
    git(web(repo), 'update-ref', 'refs/remotes/origin/develop', tip)
    expect(await collect()).toEqual([])
  })

  it('子仓库缺失、不是仓库：拒绝，不当作没改，提示重新扫描', async () => {
    cfg = { ...cfg, subRepos: [{ path: 'libs/gone' }, { path: 'plain' }] }
    await mkdir(join(worker, 'plain'))
    const e = await collect().catch((x: Error) => x.message)
    expect(e).toContain('`libs/gone`：目录不存在')
    expect(e).toContain('重新扫描')
    expect(e).toContain('`plain`：')
    expect(e).toContain('不是独立的 git 仓库')
  })

  it('登记在另一个子仓库里面的，不算外层没提交的改动', async () => {
    const inner = join(web(worker), 'inner')
    await init(inner)
    await commit(inner, 'i.txt')
    await expect(collect()).rejects.toThrow('没提交')
    await init(join(web(repo), 'inner'))
    await rm(join(web(repo), 'inner'), { recursive: true })
    await cp(inner, join(web(repo), 'inner'), { recursive: true })
    cfg = { ...cfg, subRepos: [{ path: 'libs/web' }, { path: 'libs/web/inner' }] }
    expect(await collect()).toEqual([])
  })
})

describe('独立克隆', () => {
  beforeEach(async () => {
    git(web(repo), 'worktree', 'remove', '--force', web(worker))
    await cp(web(repo), web(worker), { recursive: true })
  })

  it('没改过放行；改过的拒绝，请用户换成 worktree；以前记下的仍是没合入', async () => {
    expect(await collect()).toEqual([])
    const tip = await change()
    await expect(collect()).rejects.toThrow('把它换成 worktree')
    const changes = [{ path: 'libs/web', branch: 'develop', commit: tip }]
    expect(await svc.gate(task({ subRepoChanges: changes }))).toContain('还有子仓库没合入')
    // 在克隆自己的工作分支里合入也不算
    git(web(worker), 'switch', '-q', 'develop')
    git(web(worker), 'merge', '-q', '--ff-only', BRANCH)
    expect(await svc.gate(task({ subRepoChanges: changes }))).toContain('还有子仓库没合入')
  })

  it('直接提交在克隆的工作分支上：不会被当作没改', async () => {
    await commit(web(worker), 'b.txt')
    await expect(collect()).rejects.toThrow('现在是分支 `develop`')
  })

  it('只有会话自己的克隆、仓库目录和主工作目录里都没有：拒绝', async () => {
    await rm(web(repo), { recursive: true })
    await expect(collect()).rejects.toThrow('仓库目录和主工作目录里都没有它，各会话目录里的都是独立克隆')
  })
})

describe('登记「已合并」前核对', () => {
  it('暂缓的快进完成前再核对一次：期间工作分支退回去了就不快进，通知 reviewer', async () => {
    await change()
    const head = await commit(worker, 'main.txt')
    const changes = (await collect()) ?? []
    const old = git(web(repo), 'rev-parse', 'develop')
    git(web(repo), 'merge', '-q', '--no-ff', '-m', 'merge', BRANCH)
    const { t, landed, told } = tracker(() => changes)
    const lock = join(repo, '.git', RELEASE_LOCK)
    await writeFile(lock, '')
    expect(await t.landOrDefer('TK-1', { commit: head, actor: 'demo-reviewer' })).toMatchObject({ kind: 'blocked' })
    git(web(repo), 'reset', '-q', '--hard', old)
    await rm(lock)
    await t.tick()
    expect(landed).toEqual([])
    expect(told[0]).toContain('还有子仓库没合入')
    expect(git(repo, 'rev-parse', 'develop')).not.toBe(head)
    expect(existsSync(join(repo, '.git', ARTIFACT_LOCK))).toBe(false)
    // app 自己合并的由合并器保证几个仓库一起合入，不经过这里
    expect(await t.landOrDefer('TK-1', { commit: head, actor: 'flagship', onSettled: () => undefined })).toMatchObject({ kind: 'landed' })
  })

  it('待决定的原工作分支仍按原来的核对；列表为空时就请求合并的由 app 接手；没有子仓库的项目不核对', async () => {
    const tip = await change()
    git(web(repo), 'branch', 'next', BRANCH)
    const rec = [{ path: 'libs/web', branch: 'develop', commit: tip }]
    expect(await svc.gate(task({ subRepoChanges: rec }))).toContain('应合入 `develop`')
    cfg = { ...cfg, subRepos: [{ path: 'libs/web', branch: 'next' }] }
    expect(await svc.gate(task({ subRepoChanges: rec }))).toBeUndefined()
    expect(await svc.gate(task())).toContain('请求合并时项目的子仓库列表还是空的')
    cfg = { ...cfg, subRepos: undefined }
    expect(await svc.gate(task())).toBeUndefined()
  })

  it('有问题的子仓库：没改它的任务照常，改了它的请求合并和登记都拦下', async () => {
    svc = new SubRepoService({ ...deps(), blocked: async (p) => (p === 'libs/web' ? '两边各有新提交' : undefined) })
    expect(await collect()).toEqual([])
    const tip = await change()
    await expect(collect()).rejects.toThrow('两边各有新提交')
    const rec = [{ path: 'libs/web', branch: 'develop', commit: tip }]
    expect(await svc.gate(task({ subRepoChanges: rec }))).toContain('现在不能合并：两边各有新提交')
  })

  it('父任务和子任务改了子仓库：请求合并时拒绝；没改的照常', async () => {
    expect(await svc.collect({ ...task(), assignee: 'demo-worker-1', parentId: 'TK-9' }, 'demo-worker-1')).toEqual([])
    await change()
    await expect(svc.collect({ ...task(), assignee: 'demo-worker-1', parentId: 'TK-9' }, 'demo-worker-1')).rejects.toThrow('只支持主仓库')
  })

  it('任务详情：待合并时现查，合并后不再随仓库变化', async () => {
    const rec = [{ path: 'libs/web', branch: 'develop', commit: await change() }]
    expect(await svc.view(task({ subRepoChanges: rec }))).toMatchObject([{ state: 'missing' }])
    expect(await svc.view(task({ status: 'merged', subRepoChanges: rec }))).toMatchObject([{ state: 'merged' }])
    expect(await svc.view(task({ status: 'merged', subRepoChanges: rec, subRepoWaiver: '压缩' }))).toMatchObject([{ state: 'waived' }])
  })
})
