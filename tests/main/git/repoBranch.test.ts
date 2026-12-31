import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, vi } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { applyRepoBranch, checkRepoBranch, gitReason, publicCheck, quietNetEnv, realNet, type RepoBranchOptions, type RepoBranchPlan } from '../../../src/main/git/repoBranch'
import { branchPlanText, isBranchProblem } from '../../../src/shared/repoBranch'
import { both, it } from '../../helpers/realGit'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'

vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

/** 一个仓库的工作分支：远端 up（默认分支 trunk）、本地 repo，工作分支 work（docs/requirements/multi-repo.md §1.3）。 */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const deps = { git: realGit(), net: realNet(realGit()) }

let tmp: string
let up: string
let repo: string

async function init(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'trunk')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
}
async function commit(dir: string, file: string): Promise<string> {
  await writeFile(join(dir, file), `${file}\n`)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
  return git(dir, 'rev-parse', 'HEAD')
}
const check = (o: Partial<RepoBranchOptions> = {}): Promise<RepoBranchPlan> => checkRepoBranch(deps, repo, 'work', { sub: true, ...o })
const localTip = (): string => git(repo, 'rev-parse', 'refs/heads/work')

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'flagship-repo-branch-')))
  up = join(tmp, 'up')
  repo = join(tmp, 'repo')
  await init(up)
  await commit(up, 'a.txt')
  await init(repo)
  git(repo, 'remote', 'add', 'origin', up)
  git(repo, 'fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/trunk:refs/remotes/origin/trunk')
  git(repo, 'reset', '-q', '--hard', 'refs/remotes/origin/trunk')
})

describe('本地和远端各有没有', () => {
  both('本地没有、远端有：拉取下来建同名分支，记下上游；再查就是一样', async () => {
    git(up, 'switch', '-q', '-c', 'work')
    const tip = await commit(up, 'b.txt')
    const p = await check()
    expect(publicCheck(p)).toMatchObject({ state: 'use-remote', remote: 'origin', remotes: ['origin'] })
    expect(git(repo, 'branch', '--list', 'work')).toBe('') // 只查不建
    await applyRepoBranch(deps.git, repo, p)
    expect(localTip()).toBe(tip)
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'work@{upstream}')).toBe('origin/work')
    expect(await check()).toMatchObject({ state: 'use-local', ahead: 0, behind: 0 })
  })

  it('本地有、远端没有；本地领先：用本地的，不动', async () => {
    git(repo, 'switch', '-q', '-c', 'work')
    expect(await check()).toMatchObject({ state: 'use-local' })
    git(up, 'branch', 'work')
    const tip = await commit(repo, 'mine.txt')
    const p = await check()
    expect(p).toMatchObject({ state: 'use-local', ahead: 1, behind: 0 })
    await applyRepoBranch(deps.git, repo, p)
    expect(localTip()).toBe(tip)
  })

  both('本地落后：没检出时直接快进；检出且干净时连文件一起更新；有没提交的改动时不动', async () => {
    git(up, 'switch', '-q', '-c', 'work')
    git(repo, 'branch', 'work')
    const one = await commit(up, 'b.txt')
    const p = await check()
    expect(p).toMatchObject({ state: 'update', behind: 1 })
    await applyRepoBranch(deps.git, repo, p)
    expect(localTip()).toBe(one)

    git(repo, 'switch', '-q', 'work')
    const two = await commit(up, 'c.txt')
    await applyRepoBranch(deps.git, repo, await check())
    expect(localTip()).toBe(two)
    expect(git(repo, 'status', '--porcelain')).toBe('')

    await commit(up, 'd.txt')
    await writeFile(join(repo, 'a.txt'), '没提交\n')
    const blocked = await check()
    expect(blocked).toMatchObject({ state: 'update-blocked', behind: 1, checkedOutAt: repo })
    expect(await applyRepoBranch(deps.git, repo, blocked)).toBe(blocked)
    expect(localTip()).toBe(two)
  })

  it('查完以后本地分支又变了：不覆盖', async () => {
    git(up, 'switch', '-q', '-c', 'work')
    git(repo, 'branch', 'work')
    await commit(up, 'b.txt')
    const p = await check()
    git(repo, 'switch', '-q', 'work')
    const mine = await commit(repo, 'mine.txt')
    git(repo, 'switch', '-q', 'trunk')
    expect(await applyRepoBranch(deps.git, repo, p)).toMatchObject({ state: 'update-blocked' })
    expect(localTip()).toBe(mine)
  })

  it('两边各有新提交：列出两边的，不动', async () => {
    git(up, 'switch', '-q', '-c', 'work')
    git(repo, 'switch', '-q', '-c', 'work')
    await commit(up, 'theirs.txt')
    const mine = await commit(repo, 'mine.txt')
    const p = await check()
    expect(p).toMatchObject({ state: 'diverged', ahead: 1, behind: 1 })
    expect(p.onlyLocal?.join()).toContain('add mine.txt')
    expect(p.onlyRemote?.join()).toContain('add theirs.txt')
    await applyRepoBranch(deps.git, repo, p)
    expect(localTip()).toBe(mine)
  })

  it('两边都没有：不建；子仓库记下远端默认分支并取到最新', async () => {
    const tip = await commit(up, 'new.txt')
    const p = await check()
    expect(p).toMatchObject({ state: 'none', defaultBranch: 'trunk' })
    expect(isBranchProblem(p, true)).toBe(false)
    await applyRepoBranch(deps.git, repo, p)
    expect(git(repo, 'rev-parse', 'refs/remotes/origin/HEAD')).toBe(tip)
    expect(git(repo, 'branch', '--list', 'work')).toBe('')
    // 之后不联网也知道从哪里开始
    expect(await check({ lastFetch: true })).toMatchObject({ state: 'none', defaultBranch: 'trunk', fromLastFetch: true })
  })
})

describe('远端', () => {
  both('连不上：写明原因和上次拉取的时间，不当成远端没有；用户可以按上次的结果继续', async () => {
    git(up, 'branch', 'work')
    git(repo, 'fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/work:refs/remotes/origin/work')
    await rename(up, `${up}-gone`)
    const p = await check()
    expect(p).toMatchObject({ state: 'unreachable', remote: 'origin' })
    expect(p.reason).toContain('does not appear to be a git repository')
    expect(p.fetchedAt).toBeGreaterThan(0)
    expect(branchPlanText(p, true)).toMatch(/连不上远端 origin，不知道上面有没有 work（上次拉取是/)
    await applyRepoBranch(deps.git, repo, p)
    expect(git(repo, 'branch', '--list', 'work')).toBe('')
    const last = await check({ lastFetch: true })
    expect(last).toMatchObject({ state: 'use-remote', fromLastFetch: true })
    expect(branchPlanText(last, true)).toContain('按上次拉取的结果')
  })

  it('没有远端：只看本地；子仓库没有工作分支就没有起点，要用户处理', async () => {
    await init(join(tmp, 'alone'))
    repo = join(tmp, 'alone')
    expect(await check()).toMatchObject({ state: 'error', reason: '仓库里还没有任何提交' })
    await commit(repo, 'a.txt')
    const none = await check()
    expect(none).toMatchObject({ state: 'none', remotes: [] })
    expect([isBranchProblem(none, true), isBranchProblem(none, false)]).toEqual([true, false])
    git(repo, 'branch', 'work')
    expect(await check()).toMatchObject({ state: 'use-local', remotes: [] })
  })

  it('多个远端：默认 origin，可以改选；没有 origin 时等用户选，只有一个也一样', async () => {
    const other = join(tmp, 'other')
    await init(other)
    await commit(other, 'o.txt')
    git(other, 'branch', 'work')
    git(repo, 'remote', 'add', 'backup', other)
    expect(await check()).toMatchObject({ state: 'none', remote: 'origin', remotes: ['backup', 'origin'] })
    expect(await check({ remote: 'backup' })).toMatchObject({ state: 'use-remote', remote: 'backup' })
    await init(join(tmp, 'one'))
    repo = join(tmp, 'one')
    git(repo, 'remote', 'add', 'backup', other)
    expect(await check()).toMatchObject({ state: 'choose-remote', remotes: ['backup'] })
  })

  it('子仓库的 .git 坏了：不会查到主仓库头上', async () => {
    await mkdir(join(repo, 'libs/web'), { recursive: true })
    expect(await checkRepoBranch(deps, join(repo, 'libs/web'), 'work', { sub: true })).toMatchObject({ state: 'error', reason: expect.stringContaining('不是独立的 git 仓库') as string })
  })
})

describe('联网时不等人输入', () => {
  it('关掉终端、图形密码框和 ssh 提问；保留用户自己的 ssh 命令', () => {
    const env = quietNetEnv({ PATH: '/bin' }, 'ssh -i key')
    expect(env).toMatchObject({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' })
    expect(env.GIT_SSH_COMMAND).toMatch(/^ssh -i key -o BatchMode=yes/)
  })
  it('出错原因里去掉地址带的账号', () => {
    expect(gitReason("warning: x\nfatal: unable to access 'https://user:secret@git.example.invalid/a.git/': timeout\n")).toBe("unable to access 'https://git.example.invalid/a.git/': timeout")
  })
})
