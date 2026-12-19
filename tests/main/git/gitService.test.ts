import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

describe('ensureWorktree', () => {
  it('creates worktree with new branch from base, then reuses it', async () => {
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
    // 多个调用方（补全 / 创建项目 / 会话启动）同时确保同一集成目录：输家重验后按复用成功，而不是报错
    const results = await Promise.all(Array.from({ length: 6 }, () => ensureWorktree(repo, wt, { branch: 'develop' })))
    expect(results.every((r) => r === 'created' || r === 'reused')).toBe(true)
    expect(results.some((r) => r === 'created')).toBe(true)
    expect(await branchCheckedOutAt(repo, 'develop')).toBe(await fs.realpath(wt))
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
