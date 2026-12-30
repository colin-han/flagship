import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, vi } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { defaultIntegrationDir, integrationDirFrom, integrationLocationOf, parseWorktreeList } from '../../../src/main/git/integrationDir'
import { resolveSessionCwd } from '../../../src/main/git/gitService'
import type { ProjectConfig, SessionConfig } from '../../../src/shared/types'
import { makeSplitRepo } from './splitRepo'
import { both, it } from '../../helpers/realGit'

// 主工作目录（检出主工作分支的目录）的解析，本机看板 TK-47：真实 git 仓库上的用例见 tests/helpers/timeouts.ts。
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await fs.rm(r, { recursive: true, force: true })
})

const split = async () => {
  const r = await makeSplitRepo()
  roots.push(r.root)
  return r
}
/** 与主进程一致的真实 git 执行器（失败抛错） */
const exec = promisify(execFile)
const run = (cwd: string, args: readonly string[]): Promise<string> => exec('git', [...args], { cwd }).then((r) => r.stdout)

describe('parseWorktreeList', () => {
  it('解析每个 worktree 的目录与分支（detached 没有 branch）', () => {
    const list = parseWorktreeList('worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo-wt/integration\nHEAD def\nbranch refs/heads/feature/x\n\nworktree /repo-wt/reviewer\nHEAD 123\n\ndetached\n')
    expect(list).toEqual([
      { dir: '/repo', branch: 'main' },
      { dir: '/repo-wt/integration', branch: 'feature/x' },
      { dir: '/repo-wt/reviewer' }
    ])
  })
})

describe('主工作目录的解析（本机看板 TK-47）', () => {
  it('规则：主工作分支检出的目录；没有检出用 <worktreeRoot>/integration；没有 worktreeRoot 退回仓库目录', () => {
    const base = { repoPath: '/repo', mainBranch: 'feature/x' }
    expect(integrationDirFrom([{ dir: '/repo', branch: 'main' }, { dir: '/wt/integration', branch: 'feature/x' }], base)).toBe('/wt/integration')
    expect(integrationDirFrom([{ dir: '/repo', branch: 'main' }], { ...base, worktreeRoot: '/wt' })).toBe(join('/wt', 'integration'))
    expect(defaultIntegrationDir(base)).toBe('/repo')
  })

  both('仓库目录检出 main、主工作分支 feature/x 检出在另一个 worktree：主工作目录是那个 worktree', async () => {
    const r = await split()
    const cfg = { repoPath: r.repo, mainBranch: 'feature/x', worktreeRoot: r.worktreeRoot }
    const loc = await integrationLocationOf(cfg, run)
    expect(loc).toEqual({ dir: r.integration, branch: 'feature/x', checkedOut: true, exists: true })
    // 会话的 integration 工作目录与它一致
    expect(await resolveSessionCwd(cfg as unknown as ProjectConfig, { role: 'reviewer', cwd: 'integration' } as unknown as SessionConfig)).toEqual({ dir: r.integration, branch: 'feature/x' })
  })

  it('主工作分支就检出的仓库目录（两者是同一个目录）：主工作目录就是仓库目录', async () => {
    const r = await split()
    const loc = await integrationLocationOf({ repoPath: r.repo, mainBranch: 'main', worktreeRoot: r.worktreeRoot }, run)
    expect(loc).toMatchObject({ dir: await fs.realpath(r.repo), checkedOut: true, exists: true })
  })

  it('主工作目录尚未创建（主工作分支没有检出、worktree 还没建）：给出它应该在的位置，exists = false；git 读不了时同样处理', async () => {
    const r = await split()
    const worktreeRoot = join(r.root, 'wt2')
    const loc = await integrationLocationOf({ repoPath: r.repo, mainBranch: 'develop', worktreeRoot }, run)
    expect(loc).toEqual({ dir: join(worktreeRoot, 'integration'), branch: 'develop', checkedOut: false, exists: false })
    // 目录在、但检出的不是主工作分支：位置照常给出，exists = true、checkedOut = false（读写的场合另由「主工作目录当前不在主工作分支」挡住）
    const other = await integrationLocationOf({ repoPath: r.repo, mainBranch: 'feature/y', worktreeRoot: r.worktreeRoot }, run)
    expect(other).toEqual({ dir: r.integration, branch: 'feature/y', checkedOut: false, exists: true })
    // 不是 git 仓库：不抛错，按「主工作分支没有检出」处理
    const dir = await fs.mkdtemp(join(r.root, 'not-a-repo-'))
    expect(await integrationLocationOf({ repoPath: dir, mainBranch: 'develop', worktreeRoot: join(r.root, 'wt2') }, run)).toEqual({ dir: join(r.root, 'wt2', 'integration'), branch: 'develop', checkedOut: false, exists: false })
    // 会话的 integration 工作目录同样落在它应该在的位置（由 ensureWorktree 去创建）
    expect((await resolveSessionCwd({ repoPath: r.repo, mainBranch: 'develop', worktreeRoot: r.worktreeRoot } as unknown as ProjectConfig, { role: 'reviewer', cwd: 'integration' } as unknown as SessionConfig)).dir).toBe(r.integration)
  })

  it('主工作目录换了位置：下一次调用重新解析，跟到新的目录', async () => {
    const r = await split()
    const cfg = { repoPath: r.repo, mainBranch: 'feature/x', worktreeRoot: r.worktreeRoot }
    expect((await integrationLocationOf(cfg, run)).dir).toBe(r.integration)
    const moved = join(r.worktreeRoot, 'integration-moved')
    r.git(r.repo, 'worktree', 'move', r.integration, moved)
    expect((await integrationLocationOf(cfg, run)).dir).toBe(moved)
  })
})
