import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import type { ProjectConfig, SessionConfig } from '../../../src/shared/types'
import {
  GitSetupError,
  assertRepoAndBranch,
  baseBranchOptions,
  branchCheckedOutAt,
  createBranch,
  ensureWorktree,
  resolveSessionCwd
} from '../../../src/main/git/gitService'
import { both, it } from '../../helpers/realGit'

// 全部用例都在真实 git 仓库上操作：见 tests/helpers/timeouts.ts。
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-git-')))
  repo = path.join(tmp, 'repo')
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await git(repo, 'commit', '--allow-empty', '-m', 'init')
  await git(repo, 'branch', 'develop')
})

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const project = (mainBranch: string): ProjectConfig => ({
  slug: 'flagship',
  name: 'Flagship',
  repoPath: repo,
  mainBranch,
  goal: '',
  worktreeRoot: path.join(tmp, 'wts'),
  sessions: []
})
const session = (cwd: SessionConfig['cwd'], role = 'architect'): SessionConfig => ({
  role,
  model: 'm',
  cwd,
  modelProvider: 'default'
})

describe('assertRepoAndBranch', () => {
  it('missing main branch throws', async () => {
    await expect(assertRepoAndBranch(repo, 'nope')).rejects.toThrow(GitSetupError)
    await expect(assertRepoAndBranch(repo, 'nope')).rejects.toThrow(/nope/)
  })
  it('non-repo throws', async () => {
    await expect(assertRepoAndBranch(tmp, 'main')).rejects.toThrow(GitSetupError)
  })
  it('existing branch passes', async () => {
    await expect(assertRepoAndBranch(repo, 'develop')).resolves.toBeUndefined()
  })
})

describe('branchCheckedOutAt', () => {
  it('finds the checkout dir or undefined', async () => {
    expect(await branchCheckedOutAt(repo, 'main')).toBe(repo)
    expect(await branchCheckedOutAt(repo, 'develop')).toBeUndefined()
  })
})

/** 往 develop 上加一个被跟踪的 README.md（用底层命令，不切换主工作区检出的分支）。 */
async function addReadmeToDevelop(): Promise<void> {
  const file = path.join(tmp, 'README.md')
  await fs.writeFile(file, 'hello\n')
  const blob = await git(repo, 'hash-object', '-w', file)
  await git(repo, 'update-index', '--add', '--cacheinfo', `100644,${blob},README.md`)
  const tree = await git(repo, 'write-tree')
  const commit = await git(repo, 'commit-tree', tree, '-p', 'develop', '-m', 'add README')
  await git(repo, 'update-ref', 'refs/heads/develop', commit)
  await git(repo, 'read-tree', '--empty')
}

/**
 * 构造「没建完的 worktree」（本机看板 TK-66）：上一次 git worktree add 写完 .git 指针文件、检出文件之后、登记完成之前中断——
 * 登记目录里没有 gitdir 文件，所以 git worktree list 里没有它。files：目录里的文件（相对路径 → 内容；以 / 结尾表示空目录）。
 */
async function makeUnfinishedWorktree(name: string, files: Record<string, string>): Promise<string> {
  const wt = path.join(tmp, 'wts', name)
  const admin = path.join(repo, '.git', 'worktrees', name)
  await fs.mkdir(admin, { recursive: true })
  await fs.writeFile(path.join(admin, 'HEAD'), 'ref: refs/heads/develop\n')
  await fs.writeFile(path.join(admin, 'commondir'), '../..\n')
  await fs.mkdir(wt, { recursive: true })
  await fs.writeFile(path.join(wt, '.git'), `gitdir: ${admin}\n`)
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(wt, rel.replace(/\/$/, ''))
    await fs.mkdir(path.dirname(target), { recursive: true })
    if (rel.endsWith('/')) await fs.mkdir(target, { recursive: true })
    else await fs.writeFile(target, content)
  }
  return wt
}

describe('ensureWorktree', () => {
  both('creates worktree with new branch from base, then reuses it', async () => {
    const wt = path.join(tmp, 'wts', 'architect')
    expect(await ensureWorktree(repo, wt, { branch: 'flagship/architect', createFrom: 'develop' })).toBe('created')
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('flagship/architect')
    expect(await ensureWorktree(repo, wt, { branch: 'flagship/architect', createFrom: 'develop' })).toBe('reused')
  })
  it('checks out an existing branch without -b', async () => {
    await git(repo, 'branch', 'flagship/x', 'develop')
    const wt = path.join(tmp, 'wts', 'x')
    expect(await ensureWorktree(repo, wt, { branch: 'flagship/x', createFrom: 'develop' })).toBe('created')
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('flagship/x')
  })
  it('branch checked out elsewhere throws GitSetupError', async () => {
    const wt = path.join(tmp, 'wts', 'm')
    await expect(ensureWorktree(repo, wt, { branch: 'main' })).rejects.toThrow(GitSetupError)
  })
  it('并发确保同一目录：全部成功，不撞 already exists（TK-65）', async () => {
    const wt = path.join(tmp, 'wts', 'race')
    // 多个调用方（补全 / 创建项目 / 会话启动）同时确保同一主工作目录：输家重验后按复用成功，而不是报错
    const results = await Promise.all(Array.from({ length: 6 }, () => ensureWorktree(repo, wt, { branch: 'develop' })))
    expect(results.every((r) => r === 'created' || r === 'reused')).toBe(true)
    expect(results.some((r) => r === 'created')).toBe(true)
    expect(await branchCheckedOutAt(repo, 'develop')).toBe(await fs.realpath(wt))
  })
  both('没建完的 worktree：目录里只有目标分支的文件 → 清掉残留并重建（本机看板 TK-66）', async () => {
    await addReadmeToDevelop()
    const wt = await makeUnfinishedWorktree('integration', { 'README.md': 'hello\n' })
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain('integration')
    expect(await ensureWorktree(repo, wt, { branch: 'develop' })).toBe('created')
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop')
    expect(await git(wt, 'status', '--porcelain')).toBe('')
    // 登记目录重新建完整了
    expect(await fs.readFile(path.join(repo, '.git', 'worktrees', 'integration', 'gitdir'), 'utf8')).toContain('integration')
    expect(await ensureWorktree(repo, wt, { branch: 'develop' })).toBe('reused')
  })
  it('没建完的 worktree：目标分支还不存在、要从基线新建时同样清理（本机看板 TK-66）', async () => {
    await addReadmeToDevelop()
    const wt = await makeUnfinishedWorktree('fresh', { 'README.md': 'hello\n' })
    expect(await ensureWorktree(repo, wt, { branch: 'flagship/fresh', createFrom: 'develop' })).toBe('created')
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('flagship/fresh')
  })
  it('没建完的 worktree：仓库目录经符号链接传入时也认得出来——指针文件里是真实路径，两边都按真实路径比较（本机看板 TK-66）', async () => {
    await addReadmeToDevelop()
    // 残留的指针文件指向真实路径下的登记目录（git 写的就是这个）；调用方拿到的仓库目录却经过一层符号链接
    const wt = await makeUnfinishedWorktree('linked', { 'README.md': 'hello\n' })
    const link = path.join(tmp, 'repo-link')
    await fs.symlink(repo, link)
    expect(link).not.toBe(repo)
    expect(await ensureWorktree(link, wt, { branch: 'develop' })).toBe('created')
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop')
  })
  both('没建完的 worktree：目录里有目标分支之外的文件或空目录 → 不删，报错点名（本机看板 TK-66）', async () => {
    await addReadmeToDevelop()
    const wt = await makeUnfinishedWorktree('keepme', { 'README.md': 'hello\n', 'notes/我的笔记.txt': '别删\n' })
    await expect(ensureWorktree(repo, wt, { branch: 'develop' })).rejects.toThrow(/没建完的 worktree.*我的笔记\.txt/)
    // 空目录不是 git 检出来的，同样不替用户删
    const empty = await makeUnfinishedWorktree('hasempty', { 'README.md': 'hello\n', 'scratch/': '' })
    await expect(ensureWorktree(repo, empty, { branch: 'develop' })).rejects.toThrow(/没建完的 worktree.*scratch\//)
    for (const [dir, rel, want] of [
      [wt, 'notes/我的笔记.txt', '别删\n'],
      [wt, 'README.md', 'hello\n'],
      [empty, 'README.md', 'hello\n']
    ] as const) {
      expect(await fs.readFile(path.join(dir, rel), 'utf8')).toBe(want)
    }
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain('keepme')
    expect(await fs.stat(path.join(repo, '.git', 'worktrees', 'keepme')).then(() => true)).toBe(true)
  })
  it('不是「没建完」的目录一律不动：.git 是目录、指向别的仓库、或登记目录属于别的 worktree（本机看板 TK-66）', async () => {
    // 1) 嵌套的独立仓库
    const nested = path.join(tmp, 'wts', 'nested')
    await fs.mkdir(nested, { recursive: true })
    await git(nested, 'init', '-q', '-b', 'main')
    // 2) 指针文件指向别的仓库的登记目录
    const other = path.join(tmp, 'other-repo')
    await fs.mkdir(other, { recursive: true })
    await git(other, 'init', '-q', '-b', 'main')
    const stray = path.join(tmp, 'wts', 'stray')
    await fs.mkdir(stray, { recursive: true })
    await fs.writeFile(path.join(stray, '.git'), `gitdir: ${path.join(other, '.git', 'worktrees', 'x')}\n`)
    // 3) 登记目录仍登记着别的路径（一个正常使用的 worktree）：不能把它当残留删掉
    const live = path.join(tmp, 'wts', 'live')
    expect(await ensureWorktree(repo, live, { branch: 'develop' })).toBe('created')
    const mirror = path.join(tmp, 'wts', 'mirror')
    await fs.mkdir(mirror, { recursive: true })
    await fs.writeFile(path.join(mirror, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'live')}\n`)
    for (const dir of [nested, stray, mirror]) {
      await expect(ensureWorktree(repo, dir, { branch: 'develop' })).rejects.toThrow(/已存在，但不是仓库 .* 的 worktree/)
      expect(await fs.stat(dir).then(() => true)).toBe(true)
    }
    expect(await fs.stat(path.join(nested, '.git')).then((s) => s.isDirectory())).toBe(true)
    expect(await git(live, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop')
    expect(await fs.readFile(path.join(live, '.git'), 'utf8')).toContain('worktrees/live')
  })
  both('已登记但目录缺失的残留：清掉登记并重建，之后再调用返回 reused（TK-72）', async () => {
    // 并发的 git worktree add 里输家的登记可能留下来（目录被回滚），之后每次 add 都被
    // missing but already registered 拒绝。ensureWorktree 要自愈。
    const wt = path.join(tmp, 'wts', 'stale-reg')
    expect(await ensureWorktree(repo, wt, { branch: 'develop' })).toBe('created')
    await fs.rm(wt, { recursive: true, force: true }) // 不注销，直接删目录：git 认为登记 prunable
    await expect(git(repo, 'worktree', 'add', wt, 'develop')).rejects.toThrow(/already registered/)
    expect(await ensureWorktree(repo, wt, { branch: 'develop' })).toBe('created')
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop')
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain('prunable')
    expect(await ensureWorktree(repo, wt, { branch: 'develop' })).toBe('reused')
  })
  it('已登记但目录缺失：登记已被别处重建为健康 worktree 时不动登记、按复用成功（TK-72）', async () => {
    const wt = path.join(tmp, 'wts', 'stale-live')
    expect(await ensureWorktree(repo, wt, { branch: 'develop' })).toBe('created')
    await fs.rm(wt, { recursive: true, force: true })
    await git(repo, 'worktree', 'prune')
    await git(repo, 'worktree', 'add', wt, 'develop') // 对方重建：健康登记 + 目录在
    expect(await ensureWorktree(repo, wt, { branch: 'develop' })).toBe('reused')
    expect(await git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop')
  })
  it('path occupied by non-worktree throws and creates no branch', async () => {
    const wt = path.join(tmp, 'wts', 'architect')
    await fs.mkdir(wt, { recursive: true })
    await fs.writeFile(path.join(wt, 'f.txt'), 'x')
    await expect(
      ensureWorktree(repo, wt, { branch: 'flagship/architect', createFrom: 'develop' })
    ).rejects.toThrow(GitSetupError)
    expect(await git(repo, 'branch', '--list', 'flagship/architect')).toBe('')
  })
  it('worktree on a different branch throws', async () => {
    const wt = path.join(tmp, 'wts', 'architect')
    await ensureWorktree(repo, wt, { branch: 'flagship/architect', createFrom: 'develop' })
    await expect(ensureWorktree(repo, wt, { branch: 'other', createFrom: 'develop' })).rejects.toThrow(GitSetupError)
  })
  it('requireBranch=false reuses a worktree of this repo on any branch (agent switched to a task branch)', async () => {
    const wt = path.join(tmp, 'wts', 'worker-1')
    await ensureWorktree(repo, wt, { branch: 'flagship/worker-1', createFrom: 'develop' })
    await git(wt, 'switch', '-c', 'task/TK-1-x')
    await expect(ensureWorktree(repo, wt, { branch: 'flagship/worker-1', createFrom: 'develop' })).rejects.toThrow(
      GitSetupError
    )
    expect(
      await ensureWorktree(repo, wt, { branch: 'flagship/worker-1', createFrom: 'develop', requireBranch: false })
    ).toBe('reused')
    await git(wt, 'switch', '--detach')
    expect(
      await ensureWorktree(repo, wt, { branch: 'flagship/worker-1', createFrom: 'develop', requireBranch: false })
    ).toBe('reused')
  })
  it('requireBranch=false still rejects a directory that is not a worktree of this repo', async () => {
    const wt = path.join(tmp, 'wts', 'worker-1')
    await fs.mkdir(wt, { recursive: true })
    await expect(
      ensureWorktree(repo, wt, { branch: 'flagship/worker-1', createFrom: 'develop', requireBranch: false })
    ).rejects.toThrow(GitSetupError)
  })
  it('worktree of another repo throws', async () => {
    const other = path.join(tmp, 'other')
    await fs.mkdir(other)
    await git(other, 'init', '-b', 'main')
    await git(other, 'config', 'user.name', 'T')
    await git(other, 'config', 'user.email', 't@e.com')
    await git(other, 'commit', '--allow-empty', '-m', 'i')
    const wt = path.join(tmp, 'wts', 'o')
    await ensureWorktree(other, wt, { branch: 'flagship/o', createFrom: 'main' })
    await expect(ensureWorktree(repo, wt, { branch: 'flagship/o', createFrom: 'main' })).rejects.toThrow(GitSetupError)
  })
})

describe('resolveSessionCwd', () => {
  it('repo kind has no branch', async () => {
    expect(await resolveSessionCwd(project('main'), session('repo'))).toEqual({ dir: repo })
  })
  it('worktree kind', async () => {
    expect(await resolveSessionCwd(project('develop'), session('worktree'))).toEqual({
      dir: path.join(tmp, 'wts', 'architect'),
      branch: 'flagship/architect',
      createFrom: 'develop'
    })
  })
  it('worktree kind uses the given branch name (dev/prod isolation)', async () => {
    expect(
      await resolveSessionCwd(project('develop'), session('worktree'), { worktreeBranch: (role) => `flagship-dev/${role}` })
    ).toMatchObject({ branch: 'flagship-dev/architect' })
  })
  it('integration uses repo dir when main branch is checked out there', async () => {
    expect((await resolveSessionCwd(project('main'), session('integration'))).dir).toBe(repo)
    expect(await resolveSessionCwd(project('develop'), session('integration'))).toEqual({
      dir: path.join(tmp, 'wts', 'integration'),
      branch: 'develop'
    })
  })
})

describe('createBranch', () => {
  it('creates the branch from the base without checking it out', async () => {
    await createBranch(repo, 'feature', 'main')
    expect(await git(repo, 'rev-parse', 'feature')).toBe(await git(repo, 'rev-parse', 'main'))
    expect(await git(repo, 'branch', '--show-current')).toBe('main')
  })
  it('fails in Chinese when the base does not exist, creating nothing', async () => {
    await expect(createBranch(repo, 'feature', 'nope')).rejects.toThrow(/nope/)
    await expect(createBranch(repo, 'feature', 'nope')).rejects.toMatchObject({ code: 'BASE_MISSING' })
    expect(await git(repo, 'branch', '--list', 'feature')).toBe('')
  })
  it('assertRepoAndBranch reports BRANCH_MISSING with the branch', async () => {
    await expect(assertRepoAndBranch(repo, 'nope')).rejects.toMatchObject({ code: 'BRANCH_MISSING', branch: 'nope' })
  })
})

describe('基线分支候选（TK-519）', () => {
  it('BRANCH_MISSING 带本地分支与建议基线（develop 和 main 都有取 develop）', async () => {
    const err = await assertRepoAndBranch(repo, 'feature/demo').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitSetupError)
    expect((err as GitSetupError).bases).toEqual({ branches: ['develop', 'main'], suggested: 'develop' })
  })

  it('只有 master：建议 master；用 master 作基线创建，新分支指向 master 的提交', async () => {
    await git(repo, 'branch', '-m', 'main', 'master')
    await git(repo, 'branch', '-D', 'develop')
    expect(await baseBranchOptions(repo)).toEqual({ branches: ['master'], suggested: 'master' })
    await createBranch(repo, 'feature/demo', 'master')
    expect(await git(repo, 'rev-parse', 'feature/demo')).toBe(await git(repo, 'rev-parse', 'master'))
  })

  it('只有 develop：建议 develop', async () => {
    await git(repo, 'switch', 'develop')
    await git(repo, 'branch', '-D', 'main')
    expect(await baseBranchOptions(repo)).toEqual({ branches: ['develop'], suggested: 'develop' })
  })

  it('develop / main / master 都没有：退回当前分支；不参考 origin/HEAD', async () => {
    await git(repo, 'switch', '-c', 'work')
    await git(repo, 'branch', '-D', 'main', 'develop')
    await git(repo, 'branch', 'trunk')
    await git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
    await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
    expect(await baseBranchOptions(repo)).toEqual({ branches: ['trunk', 'work'], suggested: 'work' })
  })

  it('没有任何本地分支（游离 HEAD）：候选为空，可用 HEAD 作基线创建', async () => {
    await git(repo, 'checkout', '--detach')
    await git(repo, 'branch', '-D', 'main', 'develop')
    expect(await baseBranchOptions(repo)).toEqual({ branches: [] })
    await createBranch(repo, 'feature/demo', 'HEAD')
    expect(await git(repo, 'rev-parse', 'feature/demo')).toBe(await git(repo, 'rev-parse', 'HEAD'))
  })

  it('基线不存在：BASE_MISSING 提示列出可选分支，什么也不创建', async () => {
    await git(repo, 'branch', '-m', 'main', 'master')
    const err = await createBranch(repo, 'feature/demo', 'main').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'BASE_MISSING' })
    expect((err as Error).message).toMatch(/基线分支 main 不存在，可选：.*master/)
    expect(await git(repo, 'branch', '--list', 'feature/demo')).toBe('')
  })
})
