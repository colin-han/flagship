import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import type { ProjectConfig } from '../../../src/shared/types'
import { archiveProjectData, buildManifest, previewArchive, readArchiveInfo, restoreProjectData, sessionWorktreeDirs, systemTar, type ArchiveOps } from '../../../src/main/git/projectArchive'
import { archiveFileName, archivePreviewSummary, detachedRefName, formatBytes, restoredName } from '../../../src/shared/projectArchive'

// 真实（临时）git 仓库 + 系统 tar：见 tests/helpers/timeouts.ts。
vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let projectDir: string
let archiveDir: string
let wtRoot: string
const AT = new Date('2026-12-01T10:00:00.000Z')

const project = (): ProjectConfig => ({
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
    { role: 'worker-3', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }
  ]
})

const ops = (over: Partial<ArchiveOps> = {}): ArchiveOps => ({
  projectDir,
  archiveDir,
  appVersion: '0.0.0-test',
  sessionName: (role) => `demo-${role}`,
  label: (role) => role.toUpperCase(),
  now: () => AT,
  ...over
})

/** 递归列出目录下的文件（相对路径 → 内容）。 */
async function snapshot(dir: string, base = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const d of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name)
    if (d.isDirectory()) Object.assign(out, await snapshot(p, base))
    else out[path.relative(base, p)] = await fs.readFile(p, 'utf8')
  }
  return out
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-archive-')))
  repo = path.join(tmp, 'repo')
  wtRoot = path.join(tmp, 'repo-worktrees')
  projectDir = path.join(tmp, 'data', 'projects', 'demo')
  archiveDir = path.join(tmp, 'data', 'archives')
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await fs.writeFile(path.join(repo, 'README.md'), 'hi\n')
  await git(repo, 'add', 'README.md')
  await git(repo, 'commit', '-m', 'init')
  await git(repo, 'branch', 'develop')
  // worker-1：任务分支上有一个提交，且有未提交改动；worker-2：干净
  await git(repo, 'worktree', 'add', '-b', 'task/TK-1', path.join(wtRoot, 'worker-1'), 'develop')
  await fs.writeFile(path.join(wtRoot, 'worker-1', 'a.txt'), 'a\n')
  await git(path.join(wtRoot, 'worker-1'), 'add', 'a.txt')
  await git(path.join(wtRoot, 'worker-1'), 'commit', '-m', 'TK-1')
  await fs.writeFile(path.join(wtRoot, 'worker-1', 'dirty.txt'), 'wip\n')
  await fs.writeFile(path.join(wtRoot, 'worker-1', 'README.md'), 'changed\n')
  await git(repo, 'worktree', 'add', '-b', 'demo/worker-2', path.join(wtRoot, 'worker-2'), 'develop')
  // 项目数据目录：含子目录、.bak、lock
  await fs.mkdir(path.join(projectDir, 'attachments'), { recursive: true })
  await fs.mkdir(path.join(projectDir, 'tasks'), { recursive: true })
  await fs.writeFile(path.join(projectDir, 'project.json'), '{"slug":"demo","archived":false}\n')
  await fs.writeFile(path.join(projectDir, 'events.jsonl'), '{"kind":"x"}\n')
  await fs.writeFile(path.join(projectDir, 'events.jsonl.bak'), 'bak\n')
  await fs.writeFile(path.join(projectDir, 'attachments', 'a.png'), 'png')
  await fs.writeFile(path.join(projectDir, 'tasks', 'TK-1.md'), '# TK-1\n')
  await fs.mkdir(path.join(projectDir, 'board.lock'))
})

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('纯函数', () => {
  it('文件名 / restored 名 / 保护 ref / 字节文案', () => {
    expect(archiveFileName('demo', AT)).toBe('demo-2026-12-01T100000Z.tar.gz')
    expect(restoredName('/a/demo-x.tar.gz')).toBe('/a/demo-x.restored.tar.gz')
    expect(detachedRefName('demo', 'demo-worker 1')).toBe('refs/flagship-archive/demo/demo-worker-1')
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(6 * 1024 ** 3)).toBe('6.0 GB')
  })
  it('buildManifest：版本、时间、仓库、worktree、文件数', () => {
    const m = buildManifest({ slug: 'demo', repoPath: '/r', mainBranch: 'develop' }, [], 3, AT, '1.2.3')
    expect(m).toEqual({ version: 1, slug: 'demo', archivedAt: AT.toISOString(), appVersion: '1.2.3', repoPath: '/r', mainBranch: 'develop', worktrees: [], files: 3 })
  })
  it('sessionWorktreeDirs：worktree 类按角色，integration 合并为一个，repo 类不算', () => {
    const cfg = { worktreeRoot: '/w', sessions: [...project().sessions, { role: 'reviewer', model: 's', cwd: 'integration' as const, modelProvider: 'x' }, { role: 'r2', model: 's', cwd: 'integration' as const, modelProvider: 'x' }] }
    expect(sessionWorktreeDirs(cfg).map((d) => d.dir)).toEqual(['/w/worker-1', '/w/worker-2', '/w/worker-3', '/w/integration'])
  })
})

describe('预检', () => {
  it('列出 worktree（存在 / 不存在、分支、未提交改动）、大小、压缩包路径；空间不足报错', async () => {
    const p = await previewArchive(project(), ops({ dirBytes: async () => 1000, freeBytes: async () => 1_000_000 }))
    const byRole = Object.fromEntries(p.worktrees.map((w) => [w.role, w]))
    expect(byRole['worker-1']).toMatchObject({ exists: true, branch: 'task/TK-1', dirtyFiles: 2, label: 'WORKER-1', session: 'demo-worker-1' })
    expect(byRole['worker-2']).toMatchObject({ exists: true, branch: 'demo/worker-2', dirtyFiles: 0 })
    expect(byRole['worker-3']).toMatchObject({ exists: false, bytes: 0 })
    expect(p.archivePath).toBe(path.join(archiveDir, 'demo-2026-12-01T100000Z.tar.gz'))
    expect(p.estimatedFreedBytes).toBe(2000) // 2 个 worktree + 数据目录 − 压缩包估算
    expect(archivePreviewSummary(p)).toContain('丢弃未提交改动：WORKER-1 2 个文件')
    await expect(previewArchive(project(), ops({ dirBytes: async () => 1000, freeBytes: async () => 10 }))).rejects.toThrow('剩余空间不足')
  })
})

describe('归档 → 恢复（真实 git + tar）', () => {
  it('2 个 worktree（一个有未提交改动）：归档释放 worktree 与数据，恢复后回到原分支、原 HEAD，数据全部还原，压缩包改名为 .restored', async () => {
    const before = await snapshot(projectDir)
    const head1 = await git(path.join(wtRoot, 'worker-1'), 'rev-parse', 'HEAD')
    const head2 = await git(path.join(wtRoot, 'worker-2'), 'rev-parse', 'HEAD')
    const phases: string[] = []

    const r = await archiveProjectData(project(), ops({ onProgress: (ph) => phases.push(ph) }))
    expect(r.removed.sort()).toEqual([path.join(wtRoot, 'worker-1'), path.join(wtRoot, 'worker-2')])
    expect(r.info.failed).toEqual([])
    expect(r.info.discarded).toEqual([{ label: 'WORKER-1', files: 2 }])
    expect(r.manifest.worktrees.map((w) => [w.role, w.branch, w.head])).toEqual([
      ['worker-1', 'task/TK-1', head1],
      ['worker-2', 'demo/worker-2', head2]
    ])
    expect(phases).toEqual(expect.arrayContaining(['scanning', 'packing', 'verifying', 'removing-worktrees', 'cleaning', 'done']))
    // worktree 删除、提交与分支保留；数据目录只剩 project.json + archive.json（+ lock）
    expect(existsSync(path.join(wtRoot, 'worker-1'))).toBe(false)
    expect(await git(repo, 'rev-parse', 'task/TK-1')).toBe(head1)
    expect((await fs.readdir(projectDir)).sort()).toEqual(['archive.json', 'board.lock', 'project.json'])
    expect(existsSync(r.info.archivePath)).toBe(true)
    expect((await fs.readdir(archiveDir)).filter((f) => f.endsWith('.partial'))).toEqual([])
    expect(await readArchiveInfo(projectDir)).toEqual(r.info)

    const setupRan: string[] = []
    const u = await restoreProjectData(project(), { projectDir, setup: async (role) => (setupRan.push(role), { ok: true }) })
    expect(u.worktrees.map((w) => w.status)).toEqual(['created', 'created'])
    expect(setupRan).toEqual(['worker-1', 'worker-2'])
    expect(await git(path.join(wtRoot, 'worker-1'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('task/TK-1')
    expect(await git(path.join(wtRoot, 'worker-1'), 'rev-parse', 'HEAD')).toBe(head1)
    expect(await git(path.join(wtRoot, 'worker-2'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('demo/worker-2')
    expect(await git(path.join(wtRoot, 'worker-1'), 'status', '--porcelain')).toBe('') // 未提交改动已丢弃
    expect(await snapshot(projectDir)).toEqual(before)
    expect(u.restoredArchivePath).toBe(restoredName(r.info.archivePath))
    expect(existsSync(u.restoredArchivePath)).toBe(true)
    expect(existsSync(r.info.archivePath)).toBe(false)
    expect(await readArchiveInfo(projectDir)).toBeUndefined()
  })

  it('打包失败：不删任何 worktree 或数据，不留 partial 与清单', async () => {
    const before = await snapshot(projectDir)
    const failingTar = { ...systemTar, create: async () => Promise.reject(new Error('disk full')) }
    await expect(archiveProjectData(project(), ops({ tar: failingTar }))).rejects.toThrow('未删除任何 worktree 或数据')
    expect(existsSync(path.join(wtRoot, 'worker-1', 'dirty.txt'))).toBe(true)
    expect(await snapshot(projectDir)).toEqual(before)
    expect(await fs.readdir(archiveDir)).toEqual([])
  })

  it('校验失败（压缩包文件数不对）同样不删任何东西', async () => {
    const before = await snapshot(projectDir)
    const badList = { ...systemTar, list: async () => ['./manifest.json', './project.json'] }
    await expect(archiveProjectData(project(), ops({ tar: badList }))).rejects.toThrow('校验失败')
    expect(existsSync(path.join(wtRoot, 'worker-2'))).toBe(true)
    expect(await snapshot(projectDir)).toEqual(before)
    expect(await fs.readdir(archiveDir)).toEqual([])
  })

  it('个别 worktree 删除失败：其余照常完成，失败项记入 archive.json；恢复时复用已存在的目录', async () => {
    const r = await archiveProjectData(
      project(),
      ops({
        removeWorktree: async (repoPath, dir) => {
          if (dir.endsWith('worker-2')) throw new Error('Resource busy')
          await git(repoPath, 'worktree', 'remove', '--force', dir)
        }
      })
    )
    expect(r.removed).toEqual([path.join(wtRoot, 'worker-1')])
    expect(r.info.failed).toEqual([{ path: path.join(wtRoot, 'worker-2'), reason: 'Resource busy' }])
    const u = await restoreProjectData(project(), { projectDir })
    expect(u.worktrees.map((w) => [w.path, w.status])).toEqual([
      [path.join(wtRoot, 'worker-1'), 'created'],
      [path.join(wtRoot, 'worker-2'), 'reused']
    ])
  })

  it('detached HEAD 且提交不在任何分支上：建保护 ref，恢复时用它检出并删除 ref', async () => {
    const wt = path.join(wtRoot, 'worker-2')
    await git(wt, 'checkout', '--detach')
    await fs.writeFile(path.join(wt, 'orphan.txt'), 'o\n')
    await git(wt, 'add', 'orphan.txt')
    await git(wt, 'commit', '-m', 'orphan')
    const orphan = await git(wt, 'rev-parse', 'HEAD')
    const r = await archiveProjectData(project(), ops())
    const ref = detachedRefName('demo', 'demo-worker-2')
    expect(r.manifest.worktrees.find((w) => w.role === 'worker-2')).toMatchObject({ branch: null, head: orphan, detachedRef: ref })
    expect(await git(repo, 'rev-parse', ref)).toBe(orphan)
    await restoreProjectData(project(), { projectDir })
    expect(await git(wt, 'rev-parse', 'HEAD')).toBe(orphan)
    await expect(git(repo, 'rev-parse', '--verify', '--quiet', ref)).rejects.toThrow()
  })

  it('恢复时分支被删：从清单的 HEAD 建同名分支；原路径被占用：跳过并报告', async () => {
    const head1 = await git(path.join(wtRoot, 'worker-1'), 'rev-parse', 'HEAD')
    await archiveProjectData(project(), ops())
    await git(repo, 'branch', '-D', 'task/TK-1')
    await fs.mkdir(path.join(wtRoot, 'worker-2'), { recursive: true })
    await fs.writeFile(path.join(wtRoot, 'worker-2', 'other.txt'), 'not ours')
    const u = await restoreProjectData(project(), { projectDir })
    expect(u.worktrees[0]).toMatchObject({ status: 'created' })
    expect(await git(path.join(wtRoot, 'worker-1'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('task/TK-1')
    expect(await git(repo, 'rev-parse', 'task/TK-1')).toBe(head1)
    expect(u.worktrees[1]).toMatchObject({ status: 'skipped', reason: expect.stringContaining('被占用') })
    expect(await fs.readFile(path.join(wtRoot, 'worker-2', 'other.txt'), 'utf8')).toBe('not ours')
  })

  it('压缩包不存在时恢复报错，数据目录不变', async () => {
    const r = await archiveProjectData(project(), ops())
    await fs.rm(r.info.archivePath)
    await expect(restoreProjectData(project(), { projectDir })).rejects.toThrow('压缩包不存在')
    expect(await readArchiveInfo(projectDir)).toEqual(r.info)
  })
})
