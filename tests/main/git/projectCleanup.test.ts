import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import type { ProjectConfig } from '../../../src/shared/types'
import { cleanupProject, deletableDataDir, projectWorktreeDirs, removeMergedTaskBranches, removeWorktrees } from '../../../src/main/git/projectCleanup'
import { both, it } from '../../helpers/realGit'

// 全部用例都在真实（临时）git 仓库上操作：见 tests/helpers/timeouts.ts。
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let dataDir: string
let wtRoot: string

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-cleanup-')))
  repo = path.join(tmp, 'repo')
  dataDir = path.join(tmp, 'data')
  wtRoot = path.join(tmp, 'repo-worktrees')
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await fs.writeFile(path.join(repo, 'README.md'), 'hi\n')
  await git(repo, 'add', 'README.md')
  await git(repo, 'commit', '-m', 'init')
  await git(repo, 'branch', 'develop')
  await fs.mkdir(path.join(dataDir, 'projects', 'demo', 'attachments'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'projects', 'demo', 'project.json'), '{}')
  await fs.writeFile(path.join(dataDir, 'projects', 'demo', 'attachments', 'a.png'), 'x')
  await fs.mkdir(path.join(dataDir, 'projects', 'other'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'projects', 'other', 'project.json'), '{}')
})

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const project = (over: Partial<ProjectConfig> = {}): ProjectConfig => ({
  slug: 'demo',
  name: 'Demo',
  repoPath: repo,
  mainBranch: 'develop',
  goal: '',
  worktreeRoot: wtRoot,
  sessions: [
    { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'worker-2', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'reviewer', model: 'sonnet', cwd: 'integration', modelProvider: 'claude-official' }
  ],
  ...over
})

/** 在 develop 上建一个已合入的 task 分支和一个未合入的 task 分支。 */
async function seedBranches(): Promise<void> {
  await git(repo, 'branch', 'task/TK-1-merged', 'develop')
  await git(repo, 'branch', 'task/TK-2-open', 'develop')
  const wt = path.join(tmp, 'scratch')
  await git(repo, 'worktree', 'add', wt, 'task/TK-2-open')
  await fs.writeFile(path.join(wt, 'b.txt'), 'b\n')
  await git(wt, 'add', 'b.txt')
  await git(wt, 'commit', '-m', 'unmerged work')
  await git(repo, 'worktree', 'remove', wt)
}

describe('deletableDataDir：只允许删除 <数据目录>/projects/<slug>', () => {
  it('合法时返回真实路径', async () => {
    expect(await deletableDataDir(dataDir, 'demo', project())).toBe(path.join(dataDir, 'projects', 'demo'))
  })

  it('slug 不合法（含路径穿越）拒绝', async () => {
    await expect(deletableDataDir(dataDir, '../repo', project())).rejects.toThrow('不合法')
    await expect(deletableDataDir(dataDir, '', project())).rejects.toThrow('不合法')
  })

  it('数据目录是指向别处的符号链接时拒绝', async () => {
    await fs.symlink(repo, path.join(dataDir, 'projects', 'linked'))
    await expect(deletableDataDir(dataDir, 'linked', project({ slug: 'linked' }))).rejects.toThrow('符号链接')
  })

  it('与主仓库或 worktree 根目录重叠时拒绝', async () => {
    const inside = path.join(dataDir, 'projects', 'demo', 'code')
    await fs.mkdir(inside)
    await expect(deletableDataDir(dataDir, 'demo', project({ repoPath: inside }))).rejects.toThrow('重叠')
    await expect(deletableDataDir(dataDir, 'demo', project({ worktreeRoot: dataDir }))).rejects.toThrow('重叠')
  })

  it('校验不通过时 cleanupProject 什么都不删', async () => {
    const inside = path.join(dataDir, 'projects', 'demo', 'code')
    await fs.mkdir(inside)
    await expect(cleanupProject(dataDir, project({ repoPath: inside }), { worktrees: true, branches: true })).rejects.toThrow('重叠')
    expect(existsSync(path.join(dataDir, 'projects', 'demo', 'project.json'))).toBe(true)
  })
})

describe('worktree 清理', () => {
  it('projectWorktreeDirs：改到主工作目录的 Monitor，原 worktree 仍在清理范围（TK-660）', () => {
    const dirs = projectWorktreeDirs({ worktreeRoot: wtRoot, sessions: [{ role: 'm-1', model: 'sonnet', cwd: 'integration', modelProvider: 'e', kind: 'monitor' }] })
    expect(dirs).toContain(path.join(wtRoot, 'm-1'))
  })

  it('projectWorktreeDirs：worktree 类会话与 integration，不含 repo 类', () => {
    expect(projectWorktreeDirs(project()).sort()).toEqual([path.join(wtRoot, 'integration'), path.join(wtRoot, 'worker-1'), path.join(wtRoot, 'worker-2')].sort())
  })

  both('干净的删除，不干净的跳过并说明原因；主仓库与不存在的目录跳过', async () => {
    await git(repo, 'worktree', 'add', '-b', 'demo/worker-1', path.join(wtRoot, 'worker-1'), 'develop')
    await git(repo, 'worktree', 'add', '-b', 'demo/worker-2', path.join(wtRoot, 'worker-2'), 'develop')
    await fs.writeFile(path.join(wtRoot, 'worker-2', 'wip.txt'), 'wip\n')
    const items = await removeWorktrees(repo, [path.join(wtRoot, 'worker-1'), path.join(wtRoot, 'worker-2'), path.join(wtRoot, 'nope'), repo])
    expect(items.map((i) => [path.basename(i.target), i.ok])).toEqual([
      ['worker-1', true],
      ['worker-2', false],
      ['nope', false],
      ['repo', false]
    ])
    expect(items[1].reason).toContain('不干净')
    expect(items[2].reason).toContain('不存在')
    expect(items[3].reason).toContain('主仓库')
    expect(existsSync(path.join(wtRoot, 'worker-1'))).toBe(false)
    expect(existsSync(path.join(wtRoot, 'worker-2', 'wip.txt'))).toBe(true)
    expect(existsSync(path.join(repo, 'README.md'))).toBe(true)
  })

  it('不是该仓库登记的 worktree 的目录不删', async () => {
    const stray = path.join(wtRoot, 'worker-1')
    await fs.mkdir(stray, { recursive: true })
    await fs.writeFile(path.join(stray, 'keep.txt'), 'k')
    const [item] = await removeWorktrees(repo, [stray])
    expect(item).toMatchObject({ ok: false, reason: '不是该仓库登记的 worktree' })
    expect(existsSync(path.join(stray, 'keep.txt'))).toBe(true)
  })
})

describe('task 分支清理', () => {
  both('只删已合入主工作分支的 task/*；未合入、被检出的跳过；主工作分支不动', async () => {
    await seedBranches()
    await git(repo, 'branch', 'task/TK-3-checked', 'develop')
    await git(repo, 'worktree', 'add', path.join(tmp, 'co'), 'task/TK-3-checked')
    const items = await removeMergedTaskBranches(repo, 'develop')
    const byName = Object.fromEntries(items.map((i) => [i.target, i]))
    expect(byName['task/TK-1-merged']).toMatchObject({ ok: true })
    expect(byName['task/TK-2-open']).toMatchObject({ ok: false, reason: '未合入 develop' })
    expect(byName['task/TK-3-checked']).toMatchObject({ ok: false, reason: '正被某个 worktree 检出' })
    const left = (await git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')).split('\n').sort()
    expect(left).toEqual(['develop', 'main', 'task/TK-2-open', 'task/TK-3-checked'])
  })
})

describe('cleanupProject：完整删除流程', () => {
  both('勾选两项：删干净的 worktree、已合入分支与数据目录；跳过项列出原因；主仓库、主工作分支与其他项目不受影响', async () => {
    await seedBranches()
    await git(repo, 'worktree', 'add', '-b', 'demo/worker-1', path.join(wtRoot, 'worker-1'), 'develop')
    await git(repo, 'worktree', 'add', '-b', 'demo/worker-2', path.join(wtRoot, 'worker-2'), 'develop')
    await fs.writeFile(path.join(wtRoot, 'worker-2', 'dirty.txt'), 'x')
    const report = await cleanupProject(dataDir, project(), { worktrees: true, branches: true })
    const brief = report.items.map((i) => `${i.kind}:${path.basename(i.target)}:${i.ok ? 'ok' : 'skip'}`)
    expect(brief).toEqual(['worktree:worker-1:ok', 'worktree:worker-2:skip', 'worktree:integration:skip', 'branch:TK-1-merged:ok', 'branch:TK-2-open:skip', 'data:demo:ok'])
    expect(report.items.filter((i) => !i.ok).every((i) => (i.reason ?? '') !== '')).toBe(true)
    expect(existsSync(path.join(dataDir, 'projects', 'demo'))).toBe(false)
    expect(existsSync(path.join(dataDir, 'projects', 'other', 'project.json'))).toBe(true)
    expect(existsSync(path.join(repo, 'README.md'))).toBe(true)
    expect(existsSync(path.join(wtRoot, 'worker-2', 'dirty.txt'))).toBe(true)
    const branches = (await git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')).split('\n')
    expect(branches).toEqual(expect.arrayContaining(['main', 'develop', 'task/TK-2-open']))
    expect(branches).not.toContain('task/TK-1-merged')
  })

  it('两项都不勾（默认）：只删数据目录，worktree 与分支原样保留', async () => {
    await seedBranches()
    await git(repo, 'worktree', 'add', '-b', 'demo/worker-1', path.join(wtRoot, 'worker-1'), 'develop')
    const report = await cleanupProject(dataDir, project(), { worktrees: false, branches: false })
    expect(report.items.map((i) => i.kind)).toEqual(['data'])
    expect(existsSync(path.join(wtRoot, 'worker-1'))).toBe(true)
    expect(await git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/task/')).toContain('task/TK-1-merged')
  })
})
