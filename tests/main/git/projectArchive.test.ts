import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import type { ProjectConfig } from '../../../src/shared/types'
import { archiveProjectData, buildManifest, previewArchive, readArchiveInfo, restoreProjectData, sessionWorktreeDirs, systemTar, type ArchiveOps } from '../../../src/main/git/projectArchive'
import { archiveFileName, archivePreviewSummary, detachedRefName, extraArchivedPath, formatBytes, restoredName } from '../../../src/shared/projectArchive'
import { EventLog } from '../../../src/main/store/eventLog'
import { ensureTimeline } from '../../../src/main/store/timeline/timelineMigration'
import type { ResolvedPlan } from '../../../src/main/git/archivePlan'
import { MOUNTS_FILE } from '../../../src/main/git/subRepoMounts'
import { both, it, realOnly } from '../../helpers/realGit'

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
    expect(m).toEqual({ version: 3, slug: 'demo', archivedAt: AT.toISOString(), appVersion: '1.2.3', repoPath: '/r', mainBranch: 'develop', worktrees: [], files: 3, extras: [], cleanup: [] })
  })
  it('sessionWorktreeDirs：worktree 类按角色，integration 合并为一个，repo 类不算', () => {
    const cfg = { worktreeRoot: '/w', sessions: [...project().sessions, { role: 'reviewer', model: 's', cwd: 'integration' as const, modelProvider: 'x' }, { role: 'r2', model: 's', cwd: 'integration' as const, modelProvider: 'x' }] }
    expect(sessionWorktreeDirs(cfg, '/none').map((d) => d.dir)).toEqual(['/w/worker-1', '/w/worker-2', '/w/worker-3', '/w/integration'])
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
    expect(archivePreviewSummary(p)).toContain('未提交改动打包保存（恢复时放回）：WORKER-1 2 个文件')
    await expect(previewArchive(project(), ops({ dirBytes: async () => 1000, freeBytes: async () => 10 }))).rejects.toThrow('剩余空间不足')
  })
})

const listTar = async (file: string): Promise<string[]> => (await systemTar.list(file)).map((e) => e.replace(/^\.\//, ''))

describe('未提交改动随包保存（TK-521）', () => {
  const wt1 = (): string => path.join(wtRoot, 'worker-1')

  both('有改动的 worktree：patch + 未跟踪文件进压缩包，被忽略的不进；干净的没有；归档后两个 worktree 都删除；恢复后状态与内容一致', async () => {
    // 已跟踪文件的暂存改动 + 未暂存改动 + 子目录里的未跟踪文件 + 被忽略的文件
    await fs.writeFile(path.join(wt1(), 'staged.txt'), 's\n')
    await git(wt1(), 'add', 'staged.txt')
    await fs.mkdir(path.join(wt1(), 'sub', 'deep'), { recursive: true })
    await fs.writeFile(path.join(wt1(), 'sub', 'deep', 'new.txt'), 'new\n')
    await fs.writeFile(path.join(repo, '.git', 'info', 'exclude'), 'ignored.log\nnode_modules/\n')
    await fs.writeFile(path.join(wt1(), 'ignored.log'), 'ignore me')
    await fs.mkdir(path.join(wt1(), 'node_modules'))
    await fs.writeFile(path.join(wt1(), 'node_modules', 'big.js'), 'x')

    const r = await archiveProjectData(project(), ops())
    const w1 = r.manifest.worktrees.find((w) => w.role === 'worker-1')
    const w2 = r.manifest.worktrees.find((w) => w.role === 'worker-2')
    expect(r.manifest.version).toBe(3)
    expect(w1?.savedChanges).toEqual({
      patch: 'worktrees/demo-worker-1/changes.patch',
      filesDir: 'worktrees/demo-worker-1/files',
      files: expect.arrayContaining(['dirty.txt', 'sub/deep/new.txt'])
    })
    expect(w1?.savedChanges?.files).toHaveLength(2)
    expect(w2?.savedChanges).toBeUndefined()
    expect(r.removed.sort()).toEqual([wt1(), path.join(wtRoot, 'worker-2')])
    expect(existsSync(wt1())).toBe(false)
    expect(existsSync(path.join(wtRoot, 'worker-2'))).toBe(false)

    const entries = await listTar(r.info.archivePath)
    expect(entries).toEqual(expect.arrayContaining(['worktrees/demo-worker-1/changes.patch', 'worktrees/demo-worker-1/files/dirty.txt', 'worktrees/demo-worker-1/files/sub/deep/new.txt']))
    expect(entries.some((e) => e.includes('ignored.log') || e.includes('node_modules'))).toBe(false)
    expect(entries.some((e) => e.startsWith('worktrees/demo-worker-2'))).toBe(false)

    const u = await restoreProjectData(project(), { projectDir })
    expect(u.worktrees[0]).toMatchObject({ status: 'created', changes: 'applied' })
    expect(u.worktrees[1].changes).toBeUndefined()
    expect(await git(wt1(), 'status', '--porcelain')).toBe('M README.md\n?? dirty.txt\n?? staged.txt\n?? sub/') // 暂存的新文件恢复为未跟踪（git status 输出首行空格被 trim）
    expect(await fs.readFile(path.join(wt1(), 'README.md'), 'utf8')).toBe('changed\n')
    expect(await fs.readFile(path.join(wt1(), 'staged.txt'), 'utf8')).toBe('s\n')
    expect(await fs.readFile(path.join(wt1(), 'sub', 'deep', 'new.txt'), 'utf8')).toBe('new\n')
    expect(existsSync(path.join(wt1(), 'ignored.log'))).toBe(false)
  })

  it('app 挂在仓库目录里的子仓库一起卸掉（TK-667）', async () => {
    const web = path.join(tmp, 'web')
    const mount = path.join(repo, 'libs', 'web')
    await fs.mkdir(web)
    await git(web, 'init', '-b', 'main')
    await git(web, 'config', 'user.name', 'Test')
    await git(web, 'config', 'user.email', 'test@example.com')
    await fs.writeFile(path.join(web, 'a.txt'), 'a\n')
    await git(web, 'add', 'a.txt')
    await git(web, 'commit', '-m', 'init')
    await fs.mkdir(path.dirname(mount))
    await git(web, 'worktree', 'add', '--detach', mount, 'main')
    await fs.writeFile(path.join(await git(mount, 'rev-parse', '--absolute-git-dir'), 'flagship-mounted'), '')
    await fs.writeFile(path.join(projectDir, MOUNTS_FILE), JSON.stringify({ mounts: [{ path: 'libs/web', dir: mount, repo: path.join(web, '.git') }] }))
    await archiveProjectData(project(), ops())
    expect(existsSync(mount)).toBe(false)
  })

  it('旧版本（version 1，没有 savedChanges）的压缩包仍能恢复', async () => {
    const r = await archiveProjectData(project(), ops())
    // 改写压缩包：清单降为 version 1、去掉 savedChanges 与 worktrees/ 目录（旧版归档的样子）
    const x = path.join(tmp, 'legacy')
    await fs.mkdir(x)
    await systemTar.extract(r.info.archivePath, x)
    const manifest = JSON.parse(await fs.readFile(path.join(x, 'manifest.json'), 'utf8')) as { version: number; files: number; worktrees: { savedChanges?: unknown }[] }
    manifest.version = 1
    for (const w of manifest.worktrees) delete w.savedChanges
    manifest.files -= (await listTar(r.info.archivePath)).filter((e) => e.startsWith('worktrees/') && !e.endsWith('/')).length
    await fs.rm(path.join(x, 'worktrees'), { recursive: true })
    await fs.writeFile(path.join(x, 'manifest.json'), JSON.stringify(manifest))
    await fs.rm(r.info.archivePath)
    await systemTar.create(x, r.info.archivePath)
    const u = await restoreProjectData(project(), { projectDir })
    expect(u.worktrees.map((w) => w.status)).toEqual(['created', 'created'])
    expect(u.worktrees[0].changes).toBeUndefined()
    expect(await git(wt1(), 'status', '--porcelain')).toBe('') // 旧归档里改动已丢弃
  })

  it('patch 应用失败：恢复仍然完成，patch 与文件保留在 restored-changes/<会话名>/，结果里写明位置与原因', async () => {
    await archiveProjectData(project(), ops())
    // 让 patch 套不上：分支上先提交一个冲突的 README.md 改动
    const tip = path.join(tmp, 'tip')
    await git(repo, 'worktree', 'add', tip, 'task/TK-1')
    await fs.writeFile(path.join(tip, 'README.md'), 'conflicting upstream\n')
    await git(tip, 'commit', '-am', 'conflict')
    await git(repo, 'worktree', 'remove', '--force', tip)
    const u = await restoreProjectData(project(), { projectDir })
    const r1 = u.worktrees[0]
    expect(r1).toMatchObject({ status: 'created', changes: 'kept', keptAt: path.join(projectDir, 'restored-changes', 'demo-worker-1') })
    expect(r1.changesReason).toContain('git apply 失败')
    expect(existsSync(path.join(r1.keptAt as string, 'changes.patch'))).toBe(true)
    expect(await fs.readFile(path.join(r1.keptAt as string, 'files', 'dirty.txt'), 'utf8')).toBe('wip\n')
    expect(u.worktrees[1].status).toBe('created') // 其余 worktree 与整体恢复不受影响
    expect(await readArchiveInfo(projectDir)).toBeUndefined()
    expect(await git(wt1(), 'status', '--porcelain')).toBe('') // 没有半应用
  })

  it('保存改动失败：按打包失败处理，worktree 与数据都不动，不留 worktrees/ 与清单', async () => {
    // 未跟踪文件是个无法读取的目录项：用不存在 git 目录的假 worktree 不现实，改为让 projectDir/worktrees 被一个文件占住
    await fs.writeFile(path.join(projectDir, 'worktrees'), 'blocker')
    await expect(archiveProjectData(project(), ops())).rejects.toThrow('打包项目数据失败')
    expect(existsSync(wt1())).toBe(true)
    expect(await fs.readFile(path.join(wt1(), 'dirty.txt'), 'utf8')).toBe('wip\n')
    expect(existsSync(path.join(projectDir, 'manifest.json'))).toBe(false)
  })
})

describe('按归档清单额外打包 / 清理（归档前沟通 §11）', () => {
  const wt1 = (): string => path.join(wtRoot, 'worker-1')
  let claudeDir: string
  let plan: () => ResolvedPlan

  beforeEach(async () => {
    // 仓库里被忽略的运行日志与缓存、worktree 里的测试产物、会话记录目录（都用合成数据）
    await fs.writeFile(path.join(repo, '.git', 'info', 'exclude'), 'logs/\n.cache/\ntest-results/\n')
    await fs.mkdir(path.join(repo, 'logs'))
    await fs.writeFile(path.join(repo, 'logs', 'run.log'), 'run\n')
    await fs.mkdir(path.join(repo, '.cache'))
    await fs.writeFile(path.join(repo, '.cache', 'blob'), 'cache')
    await fs.mkdir(path.join(wt1(), 'test-results'))
    await fs.writeFile(path.join(wt1(), 'test-results', 'r.json'), '{}\n')
    claudeDir = path.join(tmp, 'home', '.claude', 'projects', '-repo')
    await fs.mkdir(claudeDir, { recursive: true })
    await fs.writeFile(path.join(claudeDir, 's1.jsonl'), '{"a":1}\n')
    plan = () => ({
      include: [
        { path: path.join(repo, 'logs'), reason: '运行日志', kind: 'dir' },
        { path: path.join(wt1(), 'test-results'), reason: '测试产物', kind: 'dir' },
        { path: claudeDir, reason: '会话记录', kind: 'dir' }
      ],
      cleanup: [
        { path: path.join(repo, '.cache'), reason: '缓存', kind: 'dir' },
        { path: path.join(repo, 'logs'), reason: '已打包', kind: 'dir' },
        { path: claudeDir, reason: '已打包', kind: 'dir' }
      ]
    })
  })

  it('extraArchivedPath：extra/<序号>-<名字>，非法字符换成 -', () => {
    expect(extraArchivedPath(0, '/repo/logs')).toBe('extra/0-logs')
    expect(extraArchivedPath(2, '/a/b c/run log.txt')).toBe('extra/2-run-log.txt')
  })

  it('额外项打包到 extra/、清单 version 3 记原路径；清理项与 worktree 删除；恢复时放回原路径，已存在的文件不覆盖', async () => {
    const r = await archiveProjectData(project(), ops(), plan())
    expect(r.manifest.version).toBe(3)
    expect(r.manifest.extras).toEqual([
      { path: path.join(repo, 'logs'), archived: 'extra/0-logs', kind: 'dir', reason: '运行日志' },
      { path: path.join(wt1(), 'test-results'), archived: 'extra/1-test-results', kind: 'dir', reason: '测试产物' },
      { path: claudeDir, archived: 'extra/2--repo', kind: 'dir', reason: '会话记录' }
    ])
    expect(r.manifest.cleanup?.map((c) => c.path)).toEqual([path.join(repo, '.cache'), path.join(repo, 'logs'), claudeDir])
    const entries = await listTar(r.info.archivePath)
    expect(entries).toEqual(expect.arrayContaining(['extra/0-logs/run.log', 'extra/1-test-results/r.json', 'extra/2--repo/s1.jsonl']))
    expect(r.info.extras).toBe(3)
    expect(r.info.cleaned).toEqual([path.join(repo, '.cache'), path.join(repo, 'logs'), claudeDir])
    for (const p of [path.join(repo, '.cache'), path.join(repo, 'logs'), claudeDir, wt1()]) expect(existsSync(p), p).toBe(false)
    expect(existsSync(path.join(projectDir, 'extra'))).toBe(false) // 打包后随数据一起清理
    expect(await fs.readFile(path.join(repo, 'README.md'), 'utf8')).toBe('hi\n') // 主仓库已跟踪文件不动

    // 恢复前原路径上已经有同名文件：不覆盖
    await fs.mkdir(path.join(repo, 'logs'))
    await fs.writeFile(path.join(repo, 'logs', 'run.log'), 'newer\n')
    const u = await restoreProjectData(project(), { projectDir })
    expect(u.extras).toEqual([
      { path: path.join(repo, 'logs'), status: 'restored', skippedExisting: 1 },
      { path: path.join(wt1(), 'test-results'), status: 'restored' },
      { path: claudeDir, status: 'restored' }
    ])
    expect(await fs.readFile(path.join(repo, 'logs', 'run.log'), 'utf8')).toBe('newer\n')
    expect(await fs.readFile(path.join(wt1(), 'test-results', 'r.json'), 'utf8')).toBe('{}\n') // worktree 重建后放回
    expect(await fs.readFile(path.join(claudeDir, 's1.jsonl'), 'utf8')).toBe('{"a":1}\n')
    expect(existsSync(path.join(projectDir, 'extra'))).toBe(false) // extra/ 不当作项目数据放回
  })

  it('额外项复制失败：按打包失败处理，worktree、清理项与数据都不动', async () => {
    const bad = plan()
    bad.include.push({ path: path.join(repo, 'gone'), reason: '已被删', kind: 'dir' })
    await expect(archiveProjectData(project(), ops(), bad)).rejects.toThrow('打包项目数据失败')
    for (const p of [path.join(repo, '.cache'), path.join(repo, 'logs'), claudeDir, wt1()]) expect(existsSync(p), p).toBe(true)
    expect(existsSync(path.join(projectDir, 'extra'))).toBe(false)
    expect(existsSync(path.join(projectDir, 'manifest.json'))).toBe(false)
  })

  // 这一条同时在真实 tar 上跑
  both('打包项里的 *.lock、._* 等原样进包、恢复一致；数据目录自己的锁不打包（TK-675）', async () => {
    const logs = path.join(repo, 'logs')
    await fs.mkdir(path.join(logs, 'deps.lock'))
    await fs.writeFile(path.join(logs, 'yarn.lock'), 'yarn\n')
    await fs.writeFile(path.join(logs, 'deps.lock', 'a'), 'a\n')
    await fs.writeFile(path.join(logs, '._run.log'), 'dot\n')
    await fs.writeFile(path.join(logs, 'timeline.db-wal'), 'mine\n')
    await fs.writeFile(path.join(wt1(), 'yarn.lock'), 'cargo\n') // 未提交改动里的锁文件
    const r = await archiveProjectData(project(), ops(), plan())
    const entries = await listTar(r.info.archivePath)
    expect(entries).toEqual(expect.arrayContaining(['extra/0-logs/yarn.lock', 'extra/0-logs/deps.lock/a', 'extra/0-logs/._run.log', 'extra/0-logs/timeline.db-wal', 'worktrees/demo-worker-1/files/yarn.lock']))
    expect(entries.some((e) => e.startsWith('board.lock'))).toBe(false)
    const u = await restoreProjectData(project(), { projectDir })
    expect(u.worktrees[0]).toMatchObject({ changes: 'applied' })
    expect(await fs.readFile(path.join(logs, 'yarn.lock'), 'utf8')).toBe('yarn\n')
    expect(await fs.readFile(path.join(logs, 'deps.lock', 'a'), 'utf8')).toBe('a\n')
    expect(await fs.readFile(path.join(logs, '._run.log'), 'utf8')).toBe('dot\n')
    expect(await fs.readFile(path.join(logs, 'timeline.db-wal'), 'utf8')).toBe('mine\n')
    expect(await fs.readFile(path.join(wt1(), 'yarn.lock'), 'utf8')).toBe('cargo\n')
  })

  it('打包项里既有 worktree 又有先被删掉的清理项：复查不把自己的删除当作变化，worktree 照常删除（TK-676）', async () => {
    // 打包项 nest/ 里有会话 worktree nest/w 和清理项 nest/cache（不在任何 worktree 里）
    const nest = path.join(tmp, 'nest')
    await fs.mkdir(path.join(nest, 'cache'), { recursive: true })
    await fs.writeFile(path.join(nest, 'cache', 'blob'), 'cache')
    await git(repo, 'worktree', 'add', '-b', 'task/nest', path.join(nest, 'w'), 'develop')
    const cfg = { ...project(), worktreeRoot: nest, sessions: [{ role: 'w', model: 'sonnet', cwd: 'worktree' as const, modelProvider: 'claude-official' }] }
    const nestPlan: ResolvedPlan = {
      include: [{ path: nest, reason: '整个目录', kind: 'dir' }],
      cleanup: [{ path: path.join(nest, 'cache'), reason: '缓存', kind: 'dir' }]
    }
    const r = await archiveProjectData(cfg, ops(), nestPlan)
    expect(r.info.failed ?? []).toEqual([])
    expect(existsSync(path.join(nest, 'w'))).toBe(false)
    expect(existsSync(path.join(nest, 'cache'))).toBe(false)
  })

  describe('符号链接与套接字、管道（TK-676）', () => {
    let extra: string
    // 大小与剩余空间不是这里要测的：不跑 du（省进程）
    const quick = (over: Partial<ArchiveOps> = {}): ArchiveOps => ops({ dirBytes: async () => 0, freeBytes: async () => Number.MAX_SAFE_INTEGER, ...over })
    const planWithExtra = (): ResolvedPlan => ({ include: [{ path: extra, reason: '测试', kind: 'dir' }], cleanup: [] })
    /** worker-1 里一个被 git 忽略的文件：删掉就丢（TK-682） */
    const ignoredFile = async (): Promise<string> => {
      await fs.appendFile(path.join(repo, '.git', 'info', 'exclude'), 'ignored.log\n')
      await fs.writeFile(path.join(wtRoot, 'worker-1', 'ignored.log'), 'ig\n')
      return path.join(wtRoot, 'worker-1', 'ignored.log')
    }
    beforeEach(async () => {
      extra = path.join(tmp, 'extra')
      await fs.mkdir(extra)
      await fs.writeFile(path.join(extra, 'keep.txt'), 'k\n')
    })

    it('打包项里的链接指向会删的 worktree 内容：确认前列出；确认后只保存链接本身，不跟随', async () => {
      const target = await ignoredFile()
      await fs.symlink(target, path.join(extra, 'link-to-wt'))
      const risk = (await previewArchive(project(), quick(), [extra])).risks?.find((r) => r.kind === 'link')
      expect(risk?.details[0]).toContain(target)
      await expect(archiveProjectData(project(), quick(), planWithExtra())).rejects.toThrow('未删除')
      const r = await archiveProjectData(project(), quick({ discard: [risk?.id ?? ''] }), planWithExtra())
      const entries = await listTar(r.info.archivePath)
      expect(entries).toContain('extra/0-extra/link-to-wt')
      expect(entries.some((e) => e.startsWith('extra/0-extra/link-to-wt/'))).toBe(false)
    })

    it('worktree 里未跟踪的链接指向被忽略的内容：链接随未提交改动保存，确认前列出', async () => {
      const ignored = await ignoredFile()
      await fs.symlink(ignored, path.join(wtRoot, 'worker-1', 'link-ignored'))
      const risk = (await previewArchive(project(), quick(), [])).risks?.find((r) => r.kind === 'link')
      expect(risk?.details[0]).toContain(ignored)
      await expect(archiveProjectData(project(), quick(), undefined)).rejects.toThrow('未删除')
      const r = await archiveProjectData(project(), quick({ discard: [risk?.id ?? ''] }), undefined)
      const entries = await listTar(r.info.archivePath)
      expect(entries).toContain('worktrees/demo-worker-1/files/link-ignored')
    })

    it('数据目录里的链接指向被忽略的内容：确认前列出', async () => {
      const ignored = await ignoredFile()
      await fs.symlink(ignored, path.join(projectDir, 'tasks', 'link.md'))
      const risk = (await previewArchive(project(), quick(), [])).risks?.find((r) => r.kind === 'link')
      expect(risk?.details[0]).toContain(ignored)
      await expect(archiveProjectData(project(), quick(), undefined)).rejects.toThrow('未删除')
    })

    it('链接指向已提交的文件、或会随未提交改动保存的未跟踪文件：不提示', async () => {
      await fs.symlink(path.join(wtRoot, 'worker-1', 'a.txt'), path.join(projectDir, 'tasks', 'to-committed.md'))
      await fs.symlink(path.join(wtRoot, 'worker-1', 'dirty.txt'), path.join(projectDir, 'tasks', 'to-dirty.md'))
      const risks = (await previewArchive(project(), quick(), [])).risks ?? []
      expect(risks.filter((r) => r.kind === 'link')).toEqual([])
    })

    it('清理项里没打包的内容：链接指向它，确认前列出', async () => {
      const cleanme = path.join(tmp, 'cleanme')
      await fs.mkdir(cleanme)
      await fs.writeFile(path.join(cleanme, 'x.txt'), 'x\n')
      await fs.symlink(path.join(cleanme, 'x.txt'), path.join(extra, 'link-cleanme'))
      const risk = (await previewArchive(project(), quick(), [extra], [cleanme])).risks?.find((r) => r.kind === 'link')
      expect(risk?.details[0]).toContain(path.join(cleanme, 'x.txt'))
    })

    it('链接指向别处（不会删）：不提示', async () => {
      const outside = path.join(tmp, 'outside.txt')
      await fs.writeFile(outside, 'o\n')
      await fs.symlink(outside, path.join(extra, 'link-out'))
      const risks = (await previewArchive(project(), quick(), [extra])).risks ?? []
      expect(risks.filter((r) => r.kind === 'link')).toEqual([])
    })

    // 打包项与数据目录里各一个管道：确认前都列出；确认「不要了」后都跳过，其余照常打包（TK-682）
    realOnly('打包项与数据目录里的管道：确认前列出；确认「不要了」后跳过，其余照常打包', async () => {
      await run('mkfifo', [path.join(extra, 'pipe')])
      await run('mkfifo', [path.join(projectDir, 'tasks', 'pipe')])
      const risks = (await previewArchive(project(), quick(), [extra])).risks?.filter((r) => r.kind === 'special') ?? []
      expect(risks.map((r) => r.details[0]).sort()).toEqual([path.join(extra, 'pipe'), path.join(projectDir, 'tasks', 'pipe')].sort())
      await expect(archiveProjectData(project(), quick(), planWithExtra())).rejects.toThrow('套接字或管道')
      const r = await archiveProjectData(project(), quick({ discard: risks.map((x) => x.id) }), planWithExtra())
      const entries = await listTar(r.info.archivePath)
      expect(entries).toContain('extra/0-extra/keep.txt')
      expect(entries).toContain('tasks/TK-1.md')
      expect(entries.some((e) => e.includes('pipe'))).toBe(false)
      expect(r.manifest.discardedNested?.map((d) => d.kind)).toEqual(['special', 'special'])
    })
  })

  it('要删的打包项在复制之后又变了：停下，什么都不删（TK-675）', async () => {
    const late = path.join(repo, 'logs', 'late.log')
    const tar = {
      ...systemTar,
      create: async (src: string, out: string) => {
        await systemTar.create(src, out)
        await fs.writeFile(late, 'late\n')
      }
    }
    await expect(archiveProjectData(project(), ops({ tar }), plan())).rejects.toThrow('复制之后又变了')
    for (const p of [late, path.join(repo, '.cache'), claudeDir, wt1()]) expect(existsSync(p), p).toBe(true)
  })

  it('放回失败只报告，不让恢复失败', async () => {
    const r = await archiveProjectData(project(), ops(), plan())
    // 原路径的父目录被一个普通文件占住：放不回去
    await fs.rm(claudeDir, { recursive: true, force: true })
    await fs.rm(path.dirname(claudeDir), { recursive: true, force: true })
    await fs.writeFile(path.dirname(claudeDir), 'not a dir')
    const u = await restoreProjectData(project(), { projectDir })
    expect(u.extras?.find((x) => x.path === claudeDir)).toMatchObject({ status: 'failed' })
    expect(u.extras?.filter((x) => x.status === 'restored')).toHaveLength(2)
    expect(existsSync(restoredName(r.info.archivePath))).toBe(true)
  })

  it('旧版本（version 2，没有 extras）的压缩包仍能恢复', async () => {
    const r = await archiveProjectData(project(), ops())
    const x = path.join(tmp, 'v2')
    await fs.mkdir(x)
    await systemTar.extract(r.info.archivePath, x)
    const manifest = JSON.parse(await fs.readFile(path.join(x, 'manifest.json'), 'utf8')) as Record<string, unknown>
    manifest.version = 2
    delete manifest.extras
    delete manifest.cleanup
    await fs.writeFile(path.join(x, 'manifest.json'), JSON.stringify(manifest))
    await fs.rm(r.info.archivePath)
    await systemTar.create(x, r.info.archivePath)
    const u = await restoreProjectData(project(), { projectDir })
    expect(u.worktrees.map((w) => w.status)).toEqual(['created', 'created'])
    expect(u.extras).toBeUndefined()
  })
})

describe('归档 → 恢复（真实 git + tar）', () => {
  both('2 个 worktree（一个有未提交改动）：归档释放 worktree 与数据，恢复后回到原分支、原 HEAD，数据全部还原，压缩包改名为 .restored', async () => {
    const before = await snapshot(projectDir)
    const dirtyStatus = await git(path.join(wtRoot, 'worker-1'), 'status', '--porcelain')
    const head1 = await git(path.join(wtRoot, 'worker-1'), 'rev-parse', 'HEAD')
    const head2 = await git(path.join(wtRoot, 'worker-2'), 'rev-parse', 'HEAD')
    const phases: string[] = []

    const r = await archiveProjectData(project(), ops({ onProgress: (ph) => phases.push(ph) }))
    expect(r.removed.sort()).toEqual([path.join(wtRoot, 'worker-1'), path.join(wtRoot, 'worker-2')])
    expect(r.info.failed).toEqual([])
    expect(r.info.discarded).toEqual([])
    expect(r.info.saved).toEqual([{ label: 'WORKER-1', files: 2 }])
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
    expect(await git(path.join(wtRoot, 'worker-1'), 'status', '--porcelain')).toBe(dirtyStatus) // 未提交改动已放回
    expect(u.worktrees[0]).toMatchObject({ changes: 'applied' })
    expect(await fs.readFile(path.join(wtRoot, 'worker-1', 'README.md'), 'utf8')).toBe('changed\n')
    expect(await fs.readFile(path.join(wtRoot, 'worker-1', 'dirty.txt'), 'utf8')).toBe('wip\n')
    expect(existsSync(path.join(projectDir, 'worktrees'))).toBe(false)
    expect(existsSync(path.join(projectDir, 'restored-changes'))).toBe(false)
    expect(await snapshot(projectDir)).toEqual(before)
    expect(u.restoredArchivePath).toBe(restoredName(r.info.archivePath))
    expect(existsSync(u.restoredArchivePath)).toBe(true)
    expect(existsSync(r.info.archivePath)).toBe(false)
    expect(await readArchiveInfo(projectDir)).toBeUndefined()
  })

  it('消息数据库随包保存（TK-559）：最新写入也在包里；打包期间有别处读它不影响；恢复后内容一致', async () => {
    await fs.rm(path.join(projectDir, 'events.jsonl'))
    await fs.rmdir(path.join(projectDir, 'board.lock'))
    await ensureTimeline(projectDir)
    const log = new EventLog(projectDir)
    for (let i = 0; i < 50; i++) await log.append({ actor: 'user', kind: 'user_input', text: `消息 ${i}` })
    const before = await log.list()
    const tar = {
      ...systemTar,
      create: async (src: string, out: string) => {
        expect(await new EventLog(src).list()).toHaveLength(50)
        await systemTar.create(src, out)
      }
    }
    const r = await archiveProjectData(project(), ops({ tar }))
    expect((await systemTar.list(r.info.archivePath)).filter((f) => f.includes('timeline.db'))).toEqual(['./timeline.db'])
    expect(await fs.readdir(projectDir)).not.toContain('timeline.db')
    expect(await log.list()).toEqual([])
    await restoreProjectData(project(), { projectDir, setup: async () => ({ ok: true }) })
    expect(await log.list()).toEqual(before)
    log.close()
  })

  realOnly('打包期间有新消息写入：按打包失败处理，数据不动', async () => {
    await fs.rm(path.join(projectDir, 'events.jsonl'))
    await fs.rmdir(path.join(projectDir, 'board.lock'))
    await ensureTimeline(projectDir)
    const log = new EventLog(projectDir)
    const tar = {
      ...systemTar,
      create: async (src: string, out: string) => {
        await systemTar.create(src, out)
        await log.append({ actor: 'user', kind: 'user_input', text: '迟到的消息' })
      }
    }
    await expect(archiveProjectData(project(), ops({ tar }))).rejects.toThrow('打包期间有新消息写入')
    expect(await log.list()).toHaveLength(1)
    log.close()
  })

  it('旧的归档包（没有数据库）：恢复后打开时迁移', async () => {
    await fs.writeFile(path.join(projectDir, 'events.jsonl'), '{"seq":1,"ts":"t","actor":"user","kind":"user_input","text":"旧消息"}\n')
    await fs.rmdir(path.join(projectDir, 'board.lock'))
    await archiveProjectData(project(), ops())
    await restoreProjectData(project(), { projectDir, setup: async () => ({ ok: true }) })
    expect(await ensureTimeline(projectDir)).toMatchObject({ events: 1 })
    const log = new EventLog(projectDir)
    expect((await log.list()).map((e) => e.text)).toEqual(['旧消息'])
    log.close()
  })

  both('打包失败：不删任何 worktree 或数据，不留 partial 与清单', async () => {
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

  both('detached HEAD 且提交不在任何分支上：建保护 ref，恢复时用它检出并删除 ref', async () => {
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
