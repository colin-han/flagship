import { execFile } from 'node:child_process'
import { promises as fs, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import { both, it, realOnly } from '../../helpers/realGit'
import type { ProjectConfig } from '../../../src/shared/types'
import { archiveProjectData, previewArchive, systemTar, type ArchiveOps, type TarOps } from '../../../src/main/git/projectArchive'
import { removeWorktrees } from '../../../src/main/git/projectCleanup'
import { scanSubRepoRisks } from '../../../src/main/git/subRepoRisk'
import type { ResolvedPlan, ResolvedPlanItem } from '../../../src/main/git/archivePlan'
import { subRepoRiskTitle, type SubRepoRisk } from '../../../src/shared/subRepoRisk'

vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout.trim()
const exists = (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false)

let tmp: string
let repo: string
let wt: string
let sub: string
let projectDir: string

async function initRepo(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await git(dir, 'init', '-b', 'main')
  await git(dir, 'config', 'user.name', 'Test')
  await git(dir, 'config', 'user.email', 'test@example.com')
}

async function commit(dir: string, file: string, message = file): Promise<void> {
  await fs.writeFile(path.join(dir, file), `${message}\n`)
  await git(dir, 'add', file)
  await git(dir, 'commit', '-m', message)
}

/** 一个内容都在远端的独立子仓库 */
async function pushedSub(dir: string): Promise<void> {
  await initRepo(dir)
  await commit(dir, 'a.txt')
  await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-nested-')))
  repo = path.join(tmp, 'repo')
  wt = path.join(tmp, 'worktrees', 'worker-1')
  sub = path.join(wt, 'libs', 'sub')
  projectDir = path.join(tmp, 'data', 'projects', 'demo')
  await initRepo(repo)
  await fs.writeFile(path.join(repo, '.gitignore'), 'libs/\n')
  await git(repo, 'add', '.gitignore')
  await git(repo, 'commit', '-m', 'init')
  await git(repo, 'worktree', 'add', '-b', 'task/TK-1', wt)
  await fs.mkdir(projectDir, { recursive: true })
  await fs.writeFile(path.join(projectDir, 'project.json'), '{}\n')
})

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const scan = (): ReturnType<typeof scanSubRepoRisks> => scanSubRepoRisks(repo, [wt])

const project = (): ProjectConfig => ({
  slug: 'demo',
  name: 'Demo',
  repoPath: repo,
  mainBranch: 'main',
  goal: '',
  worktreeRoot: path.join(tmp, 'worktrees'),
  sessions: [{ role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }]
})

const ops = (over: Partial<ArchiveOps> = {}): ArchiveOps => ({
  projectDir,
  archiveDir: path.join(tmp, 'data', 'archives'),
  appVersion: '0.0.0-test',
  sessionName: (role) => `demo-${role}`,
  label: (role) => role,
  dirBytes: async () => 1,
  freeBytes: async () => 1e12,
  ...over
})

describe('子仓库检查（TK-665）', () => {
  it('没有子仓库、或子仓库的内容都在远端：没有风险', async () => {
    expect(await scan()).toEqual([])
    await pushedSub(sub)
    expect(await scan()).toEqual([])
  })

  it('未提交的改动（含未跟踪、不含被忽略的）', async () => {
    await pushedSub(sub)
    await fs.writeFile(path.join(sub, 'a.txt'), 'changed\n')
    await fs.writeFile(path.join(sub, 'new.txt'), 'new\n')
    await fs.writeFile(path.join(sub, '.gitignore'), '.gitignore\n*.log\n')
    await fs.writeFile(path.join(sub, 'x.log'), 'x\n')
    expect(await scan()).toMatchObject([{ worktree: wt, repo: path.join('libs', 'sub'), kind: 'uncommitted', count: 2 }])
  })

  it('独立仓库里只在本地的提交', async () => {
    await pushedSub(sub)
    await commit(sub, 'b.txt', '本地提交')
    const risks = await scan()
    expect(risks).toMatchObject([{ kind: 'commits', count: 1 }])
    expect(risks[0]?.details[0]).toContain('本地提交')
  })

  it('共用仓库的 worktree：不在任何分支上的提交', async () => {
    const shared = path.join(repo, 'libs', 'sub')
    await pushedSub(shared)
    await git(shared, 'worktree', 'add', '--detach', sub)
    expect(await scan()).toEqual([])
    await commit(sub, 'c.txt')
    expect(await scan()).toMatchObject([{ kind: 'detached', count: 1 }])
    await git(sub, 'branch', 'keep')
    expect(await scan()).toEqual([])
  })

  it('.git 损坏算有问题', async () => {
    await fs.mkdir(sub, { recursive: true })
    await fs.writeFile(path.join(sub, '.git'), 'garbage\n')
    expect(await scan()).toMatchObject([{ kind: 'error', repo: path.join('libs', 'sub') }])
  })

  realOnly('真实克隆：stash 与别处没有的提交算会丢，主工作目录里能找到的不算', async () => {
    const source = path.join(repo, 'libs', 'sub')
    await initRepo(source)
    await commit(source, 'a.txt')
    await fs.mkdir(path.dirname(sub), { recursive: true })
    await git(wt, 'clone', source, sub)
    await git(sub, 'config', 'user.name', 'Test')
    await git(sub, 'config', 'user.email', 'test@example.com')
    await commit(sub, 'b.txt', '只在这里')
    await git(source, 'fetch', sub, 'main:elsewhere')
    expect(await scan()).toEqual([])
    await commit(sub, 'c.txt', '还没拿走')
    await fs.writeFile(path.join(sub, 'a.txt'), 'wip\n')
    await git(sub, 'stash')
    expect((await scan()).map((r) => [r.kind, r.count])).toEqual([['commits', 1], ['stash', 1]])
  })
})

describe('删除 worktree 前停下（TK-665）', () => {
  const dirtySub = async (): Promise<void> => {
    await pushedSub(sub)
    await fs.writeFile(path.join(sub, 'new.txt'), 'new\n')
  }

  both('归档：未确认时什么都不删；逐项确认后删除并记进清单', async () => {
    await dirtySub()
    const preview = await previewArchive(project(), ops())
    expect(preview.risks).toMatchObject([{ kind: 'uncommitted' }])
    await expect(archiveProjectData(project(), ops())).rejects.toThrow('子仓库')
    expect(await exists(path.join(sub, 'new.txt'))).toBe(true)
    const r = await archiveProjectData(project(), ops({ discard: preview.risks?.map((x) => x.id) }))
    expect(r.removed).toEqual([wt])
    expect(r.manifest.discardedNested).toMatchObject([{ kind: 'uncommitted', count: 1 }])
  })

  it('归档：确认之后内容又变了，要重新确认', async () => {
    await dirtySub()
    const discard = (await scan()).map((r) => r.id)
    await fs.writeFile(path.join(sub, 'new.txt'), 'changed again\n')
    await expect(archiveProjectData(project(), ops({ discard }))).rejects.toThrow('子仓库')
    expect(await exists(sub)).toBe(true)
  })

  it('归档：打包期间内容变了，整个归档停下', async () => {
    await dirtySub()
    const discard = (await scan()).map((r) => r.id)
    const tar: TarOps = {
      ...systemTar,
      create: async (src, out) => {
        await systemTar.create(src, out)
        await fs.writeFile(path.join(sub, 'late.txt'), 'late\n')
      }
    }
    await expect(archiveProjectData(project(), ops({ discard, tar }))).rejects.toThrow('归档期间变了')
    expect(await exists(path.join(sub, 'late.txt'))).toBe(true)
  })

  it('删除项目：子仓库有内容的 worktree 跳过，确认后删除', async () => {
    await dirtySub()
    const skipped = await removeWorktrees(repo, [wt])
    expect(skipped).toMatchObject([{ ok: false }])
    expect(skipped[0]?.reason).toContain('子仓库')
    expect(await exists(sub)).toBe(true)
    expect(await removeWorktrees(repo, [wt], { discard: (await scan()).map((r) => r.id) })).toMatchObject([{ ok: true }])
  })
})

describe('清理项与打包清单（TK-673）', () => {
  const item = (p: string, kind: 'file' | 'dir' = 'dir'): ResolvedPlanItem => ({ path: p, reason: '测试', kind })
  const plan = (include: ResolvedPlanItem[], cleanup: ResolvedPlanItem[] = []): ResolvedPlan => ({ include, cleanup })
  const tarThen = (after: () => Promise<void>): TarOps => ({
    ...systemTar,
    create: async (src, out) => {
      await systemTar.create(src, out)
      await after()
    }
  })
  const newFiles = async (...names: string[]): Promise<void> => {
    await pushedSub(sub)
    for (const n of names) await fs.writeFile(path.join(sub, n), 'new\n')
  }

  it('打包期间新增改动：清理项和 worktree 一个都不删，压缩包不留下', async () => {
    await newFiles('new.txt')
    const cache = path.join(wt, 'libs', 'cache')
    await fs.mkdir(cache)
    const discard = (await scan()).map((r) => r.id)
    const tar = tarThen(() => fs.writeFile(path.join(sub, 'late.txt'), 'late\n'))
    await expect(archiveProjectData(project(), ops({ discard, tar }), plan([], [item(cache), item(sub)]))).rejects.toThrow('归档期间变了')
    expect(await exists(path.join(sub, 'late.txt'))).toBe(true)
    expect(await exists(cache)).toBe(true)
    expect(await fs.readdir(path.join(tmp, 'data', 'archives'))).toEqual([])
  })

  it('复查通过后、删 worktree 前才改的：那个 worktree 和里面的清理项都不删', async () => {
    await newFiles('new.txt')
    const discard = (await scan()).map((r) => r.id)
    const onProgress: ArchiveOps['onProgress'] = (phase) => {
      if (phase === 'removing-worktrees') writeFileSync(path.join(sub, 'late.txt'), 'late\n')
    }
    const r = await archiveProjectData(project(), ops({ discard, onProgress }), plan([], [item(sub)]))
    expect(r.removed).toEqual([])
    expect(r.info.failed).toMatchObject([{ path: wt }])
    expect(await exists(path.join(sub, 'late.txt'))).toBe(true)
  })

  it('清理项里含子仓库：确认过就照常清理并删除', async () => {
    await newFiles('new.txt')
    const discard = (await scan()).map((r) => r.id)
    const r = await archiveProjectData(project(), ops({ discard }), plan([], [item(sub)]))
    expect(r.info.cleaned).toEqual([sub])
    expect(r.removed).toEqual([wt])
  })

  it('子仓库整个在打包清单里：不列风险、不用确认、不记「不要了」', async () => {
    await newFiles('new.txt')
    await commit(sub, 'b.txt', '本地提交')
    expect((await previewArchive(project(), ops(), [sub])).risks).toBeUndefined()
    const r = await archiveProjectData(project(), ops(), plan([item(path.dirname(sub))]))
    expect(r.removed).toEqual([wt])
    expect(r.manifest.discardedNested).toBeUndefined()
  })

  it('只打包了一部分：仍要确认，写明哪些没有打包', async () => {
    await newFiles('in.txt', 'out.txt')
    await commit(sub, 'b.txt', '本地提交')
    const include = [item(path.join(sub, 'in.txt'), 'file')]
    const risks = (await previewArchive(project(), ops(), include.map((i) => i.path))).risks ?? []
    expect(risks).toMatchObject([
      { kind: 'uncommitted', count: 1, packed: 1, details: ['out.txt'] },
      { kind: 'commits', count: 1 }
    ])
    expect(subRepoRiskTitle(risks[0] as SubRepoRisk)).toContain('另有 1 个已打包')
    await expect(archiveProjectData(project(), ops(), plan(include))).rejects.toThrow('out.txt')
  })

  it('已打包的内容在打包期间又改了：同样停下', async () => {
    await newFiles('new.txt')
    const tar = tarThen(() => fs.writeFile(path.join(sub, 'new.txt'), 'changed again\n'))
    await expect(archiveProjectData(project(), ops({ tar }), plan([item(sub)]))).rejects.toThrow('归档期间变了')
    expect(await exists(sub)).toBe(true)
  })
})

describe('清理项里的子仓库（TK-675）', () => {
  const item = (p: string, kind: 'file' | 'dir' = 'dir'): ResolvedPlanItem => ({ path: p, reason: '测试', kind })
  const plan = (cleanup: ResolvedPlanItem[], include: ResolvedPlanItem[] = []): ResolvedPlan => ({ include, cleanup })
  /** 主仓库目录里被忽略的 libs/sub，带一个未提交的文件 */
  const mainSub = async (): Promise<string> => {
    const dir = path.join(repo, 'libs', 'sub')
    await pushedSub(dir)
    await fs.mkdir(path.join(dir, 'cache'))
    await fs.writeFile(path.join(dir, 'cache', 'new.txt'), 'new\n')
    return dir
  }

  it.each([
    ['清理项目录里含子仓库', ['libs'], path.join('sub')],
    ['清理项本身就是子仓库', ['libs', 'sub'], ''],
    ['清理项在子仓库内部', ['libs', 'sub', 'cache'], '']
  ])('%s（主仓库目录）：没确认就停下，什么都不删', async (_name, parts, rel) => {
    const dir = await mainSub()
    const target = path.join(repo, ...parts)
    await expect(archiveProjectData(project(), ops(), plan([item(target)]))).rejects.toThrow('子仓库')
    expect(await exists(path.join(dir, 'cache', 'new.txt'))).toBe(true)
    expect(await exists(wt)).toBe(true)
    const preview = await previewArchive(project(), ops(), [], [target])
    expect(preview.risks).toMatchObject([{ worktree: target, repo: rel, kind: 'uncommitted', count: 1 }])
    const r = await archiveProjectData(project(), ops({ discard: preview.risks?.map((x) => x.id) }), plan([item(target)]))
    expect(r.info.cleaned).toEqual([target])
    expect(r.manifest.discardedNested).toHaveLength(1)
  })

  it('子仓库内部的清理项不涉及未提交内容：不用确认', async () => {
    const dir = await mainSub()
    await fs.mkdir(path.join(dir, 'empty'))
    await commit(dir, 'b.txt', '本地提交')
    expect((await previewArchive(project(), ops(), [], [path.join(dir, 'empty')])).risks).toBeUndefined()
  })

  it('要删的独立子仓库有本地提交：不能把它自己当成别处还有', async () => {
    const dir = path.join(repo, 'libs', 'sub')
    await pushedSub(dir)
    await commit(dir, 'b.txt', '本地提交')
    expect((await previewArchive(project(), ops(), [], [dir])).risks).toMatchObject([{ kind: 'commits', count: 1 }])
    await expect(archiveProjectData(project(), ops(), plan([item(dir)]))).rejects.toThrow('子仓库')
    expect(await exists(dir)).toBe(true)
  })

  it('已完整打包的清理项不报', async () => {
    const dir = await mainSub()
    const r = await archiveProjectData(project(), ops(), plan([item(dir)], [item(dir)]))
    expect(r.info.cleaned).toEqual([dir])
    expect(r.manifest.discardedNested).toBeUndefined()
  })

  it('worktree 里超出扫描深度的子仓库：作为清理项时也检查', async () => {
    const dir = path.join(wt, 'libs', 'a', 'b', 'c', 'sub')
    await pushedSub(dir)
    await fs.writeFile(path.join(dir, 'new.txt'), 'new\n')
    await expect(archiveProjectData(project(), ops(), plan([item(path.join(wt, 'libs'))]))).rejects.toThrow('子仓库')
    expect(await exists(path.join(dir, 'new.txt'))).toBe(true)
  })

  it('打包期间主仓库里的清理项内容变了：整个归档停下', async () => {
    const dir = await mainSub()
    const discard = (await previewArchive(project(), ops(), [], [dir])).risks?.map((x) => x.id)
    const tar: TarOps = {
      ...systemTar,
      create: async (src, out) => {
        await systemTar.create(src, out)
        await fs.writeFile(path.join(dir, 'late.txt'), 'late\n')
      }
    }
    await expect(archiveProjectData(project(), ops({ discard, tar }), plan([item(dir)]))).rejects.toThrow('归档期间变了')
    expect(await exists(path.join(dir, 'late.txt'))).toBe(true)
  })
})
