import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { WorkerConfigService, type WorkerConfigServiceHost } from '../../../src/main/controller/workerConfig'
import { PatrolService, type PatrolServiceHost } from '../../../src/main/controller/patrol'
import { ProjectIconService, type ProjectIconServiceHost } from '../../../src/main/controller/projectIcons'
import { updateScriptDir } from '../../../src/main/update/selfUpdate'
import { scanSkills } from '../../../src/main/skills/scanSkills'
import { defaultGit } from '../../../src/main/update/selfUpdate'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { settingsFileName } from '../../../src/shared/projectSettingsFile'
import type { ProjectConfig } from '../../../src/shared/types'
import type { ProjectContext } from '../../../src/main/controller/types'
import { makeSplitRepo } from './splitRepo'

/**
 * 「除发布与项目创建外，Flagship 不动仓库目录」的回归用例（本机看板 TK-48）：
 * 项目设置文件、图标、项目级 skill、巡检找嵌套仓库、自动更新的脚本，在「仓库目录检出 main、主工作分支 feature/x 在另一个 worktree」
 * 的项目里都只读写主工作目录，仓库目录的工作区与当前分支不变。真实 git 仓库上的用例，见 tests/helpers/timeouts.ts。
 */
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const T = REAL_PROCESS_TIMEOUT_MS
const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await fs.rm(r, { recursive: true, force: true })
})

interface Rig {
  root: string
  repo: string
  worktreeRoot: string
  integration: string
  cfg: ProjectConfig
  ctx: ProjectContext
  /** 仓库目录（main）现在的样子 */
  main: () => { head: string; branch: string; status: string; log: string[] }
  git: (cwd: string, ...args: string[]) => string
  put: (dir: string, rel: string, content: string) => Promise<void>
}

const split = async (opts: { created?: boolean } = {}): Promise<Rig> => {
  const r = await makeSplitRepo()
  roots.push(r.root)
  const created = opts.created ?? true
  const cfg = {
    slug: 'demo',
    name: 'Demo',
    repoPath: r.repo,
    mainBranch: created ? 'feature/x' : 'develop',
    goal: '',
    worktreeRoot: created ? r.worktreeRoot : join(r.root, 'wt-not-created'),
    sessions: [{ role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'claude-official' }]
  } as unknown as ProjectConfig
  const ctx = { cfg } as unknown as ProjectContext
  return {
    ...r,
    cfg,
    ctx,
    main: () => ({ head: r.git(r.repo, 'rev-parse', 'HEAD').trim(), branch: r.git(r.repo, 'branch', '--show-current').trim(), status: r.git(r.repo, 'status', '--porcelain'), log: r.git(r.repo, 'log', '--format=%s').trim().split('\n') })
  }
}

const gitDeps = { git: realGit(), sleep: async () => undefined, now: () => Date.now() }

describe('V1 项目设置文件：读写与提交都在主工作目录', () => {
  const service = (t: Rig): WorkerConfigService =>
    new WorkerConfigService({ requireBound: () => t.ctx, deps: { artifactGit: gitDeps }, baseEnv: process.env } as unknown as WorkerConfigServiceHost)

  it(
    '「保存到仓库」把文件写进主工作目录、提交落在主工作分支；仓库目录的 HEAD、分支、工作区、历史都没变',
    async () => {
      const t = await split()
      const before = t.main()
      const r = await service(t).saveRepoProjectSettings(1)
      expect(r.commit).toBeTruthy()
      const rel = settingsFileName('feature/x')
      // 文件在主工作目录里，提交在 feature/x 上，只提交这一个路径
      expect(JSON.parse(await fs.readFile(join(t.integration, rel), 'utf8')).settings).toMatchObject({ name: 'Demo', sessions: [{ role: 'triage' }] })
      expect(t.git(t.integration, 'branch', '--show-current').trim()).toBe('feature/x')
      expect(t.git(t.integration, 'show', '--name-only', '--format=%s', 'HEAD').trim().split('\n').filter((l) => l !== '')).toEqual([`chore(flagship): 更新项目设置（feature/x）`, rel])
      expect(t.git(t.integration, 'status', '--porcelain')).toBe('')
      // 仓库目录（main）完全没变
      expect(t.main()).toEqual(before)
      await expect(fs.stat(join(t.repo, '.flagship'))).rejects.toThrow()
      // 再比较：与仓库里的文件一致
      expect(await service(t).compareRepoProjectSettings(1)).toMatchObject({ status: 'identical' })
      // 内容没变不重复提交
      expect((await service(t).saveRepoProjectSettings(1)).commit).toBeNull()
    },
    T
  )

  it(
    '「读取 / 比较」读的是主工作目录里的文件，不是仓库目录里别的分支上的那份',
    async () => {
      const t = await split()
      const rel = settingsFileName('feature/x')
      // main 上有一份内容不同（已提交）的设置文件：如果去仓库目录读，会读到它
      await t.put(t.repo, rel, '{"version":1,"savedAt":"t","settings":{"goal":"main 上的旧设置"}}\n')
      t.git(t.repo, 'add', '-A')
      t.git(t.repo, 'commit', '-q', '-m', 'settings on main')
      const svc = service(t)
      expect(await svc.compareRepoProjectSettings(1)).toEqual({ status: 'missing' })
      await svc.saveRepoProjectSettings(1)
      const view = await svc.compareRepoProjectSettings(1)
      expect(view.status).toBe('identical')
      // 主工作目录里的文件被改了（未提交）：读到的是工作区里改过的那份
      const saved = JSON.parse(await fs.readFile(join(t.integration, rel), 'utf8')) as { settings: Record<string, unknown> }
      await t.put(t.integration, rel, `${JSON.stringify({ ...saved, settings: { ...saved.settings, goal: '主工作目录里改过' } }, null, 2)}\n`)
      expect(await svc.compareRepoProjectSettings(1)).toMatchObject({ status: 'diff', diff: expect.arrayContaining([expect.objectContaining({ path: 'goal', repo: '"主工作目录里改过"' })]) })
      expect(await fs.readFile(join(t.repo, rel), 'utf8')).toContain('main 上的旧设置')
    },
    T
  )

  it(
    '主工作目录尚未创建：保存报「主工作目录尚未创建」，不写仓库目录；读取只走 git show（没有就是 missing）',
    async () => {
      const t = await split({ created: false })
      const before = t.main()
      const svc = service(t)
      await expect(svc.saveRepoProjectSettings(1)).rejects.toThrow('主工作目录尚未创建')
      expect(await svc.compareRepoProjectSettings(1)).toEqual({ status: 'missing' })
      expect(t.main()).toEqual(before)
      await expect(fs.stat(join(t.repo, '.flagship'))).rejects.toThrow()
    },
    T
  )
})

describe('V2 项目图标：已有项目在主工作目录里找', () => {
  const SVG_A = '<svg xmlns="http://www.w3.org/2000/svg"><title>a</title></svg>'
  const SVG_MAIN = '<svg xmlns="http://www.w3.org/2000/svg"><title>main only</title></svg>'
  const service = (t: Rig): ProjectIconService => {
    const host = { contexts: new Map(), deps: {}, store: { get: async (slug: string) => (slug === t.cfg.slug ? t.cfg : undefined) } } as unknown as ProjectIconServiceHost
    return new ProjectIconService(host)
  }
  /** 主工作目录里有 resources/logo.svg 与 docs/icon-dark.png；仓库目录（main）里只有 only-main-logo.svg */
  const withIcons = async (t: Rig): Promise<void> => {
    await t.put(t.integration, 'resources/logo.svg', SVG_A)
    await t.put(t.integration, 'docs/icon-dark.png', 'x')
    await t.put(t.repo, 'only-main-logo.svg', SVG_MAIN)
  }

  it(
    '项目图标、预览、候选、相对路径换算都只看主工作目录；项目还不存在时（slug 为空）才按界面给的仓库目录找',
    async () => {
      const t = await split()
      await withIcons(t)
      const svc = service(t)
      // 项目图标（侧栏）：配置里指定的是 resources/logo.svg，只在主工作分支上有
      const withIcon = service({ ...t, cfg: { ...t.cfg, icon: { kind: 'file', path: 'resources/logo.svg' } } as ProjectConfig })
      expect(await withIcon.projectIconData('demo')).toMatchObject({ ok: true, dataUrl: `data:image/svg+xml;base64,${Buffer.from(SVG_A).toString('base64')}` })
      // 只在 main 上有的文件：对主工作分支来说不存在
      expect(await svc.previewIconFile('demo', t.repo, 'only-main-logo.svg')).toMatchObject({ ok: false, reason: '文件不存在：only-main-logo.svg' })
      expect(await svc.previewIconFile('demo', t.repo, 'resources/logo.svg')).toMatchObject({ ok: true })
      // 候选列表来自主工作目录
      expect(await svc.listIconCandidates('demo', t.repo)).toEqual(['docs/icon-dark.png', 'resources/logo.svg'])
      // 相对路径：主工作目录里的文件能换算；仓库目录里的文件不在「项目的主工作目录」内
      expect(await svc.relativizeIconFile('demo', t.repo, join(t.integration, 'resources', 'logo.svg'))).toEqual({ path: 'resources/logo.svg' })
      expect(await svc.relativizeIconFile('demo', t.repo, join(t.repo, 'only-main-logo.svg'))).toMatchObject({ error: expect.stringContaining('不在项目仓库目录内') })
      expect(await svc.iconRootDir('demo', t.repo)).toBe(t.integration)
      // 项目还不存在（新建项目表单）：按界面给的仓库目录找
      expect(await svc.iconRootDir('', t.repo)).toBe(t.repo)
      expect(await svc.listIconCandidates('', t.repo)).toEqual(['only-main-logo.svg'])
      expect(await svc.previewIconFile('', t.repo, 'only-main-logo.svg')).toMatchObject({ ok: true })
      // slug 是别的项目的（仓库目录不一致）：同样按界面给的仓库目录找
      expect(await svc.iconRootDir('other', t.repo)).toBe(t.repo)
    },
    T
  )

  it(
    '主工作目录尚未创建：给出原因，不退回仓库目录',
    async () => {
      const t = await split({ created: false })
      await t.put(t.repo, 'logo.svg', SVG_MAIN)
      const svc = service(t)
      const withIcon = service({ ...t, cfg: { ...t.cfg, icon: { kind: 'file', path: 'logo.svg' } } as ProjectConfig })
      expect(await withIcon.projectIconData('demo')).toMatchObject({ ok: false, reason: expect.stringContaining('主工作目录尚未创建') })
      expect(await svc.previewIconFile('demo', t.repo, 'logo.svg')).toMatchObject({ ok: false, reason: expect.stringContaining('主工作目录尚未创建') })
      await expect(svc.listIconCandidates('demo', t.repo)).rejects.toThrow('主工作目录尚未创建')
      await expect(svc.iconRootDir('demo', t.repo)).rejects.toThrow('主工作目录尚未创建')
    },
    T
  )
})

describe('V3 项目级 skill：在主工作目录里扫', () => {
  it('projectDir 给主工作目录时项目级 skill 来自它；null（主工作目录还没创建）时没有项目级', async () => {
    const t = await split()
    await t.put(t.integration, '.claude/skills/review/SKILL.md', '---\nname: review\ndescription: 主工作目录里的 skill\n---\n正文\n')
    await t.put(t.repo, '.claude/skills/main-only/SKILL.md', '---\nname: main-only\ndescription: main 上的 skill\n---\n正文\n')
    const home = join(t.root, 'home')
    await fs.mkdir(home, { recursive: true })
    const skills = await scanSkills({ repoPath: t.repo, projectDir: t.integration, home, disabledPlugins: [] })
    expect(skills.filter((s) => s.source === '项目').map((s) => s.name)).toEqual(['review'])
    expect(await scanSkills({ repoPath: t.repo, projectDir: null, home, disabledPlugins: [] })).toEqual([])
    // 不给 projectDir（项目创建等场合）：沿用仓库目录
    expect((await scanSkills({ repoPath: t.repo, home, disabledPlugins: [] })).map((s) => s.name)).toEqual(['main-only'])
  })
})

describe('V4 巡检找嵌套仓库：在主工作目录里找', () => {
  const service = (t: Rig): PatrolService => new PatrolService({ contexts: new Map([['demo', t.ctx]]), deps: {}, watchdog: { report: () => undefined } } as unknown as PatrolServiceHost)

  it(
    '只在主工作分支的 worktree 里有的嵌套子仓库也参与「任务分支是否已合入」的判断',
    async () => {
      const t = await split()
      // 嵌套子仓库只在主工作目录里（主工作分支的目录结构）；嵌套仓库与根仓库用同名的主工作分支，它的 task/x 还没合入
      const sub = join(t.integration, 'v6', 'sub')
      await fs.mkdir(sub, { recursive: true })
      const g = (...args: string[]): string => t.git(sub, ...args)
      t.git(sub, 'init', '-q', '-b', 'feature/x')
      await t.put(sub, 'README.md', '# sub\n')
      g('add', '-A')
      g('commit', '-q', '-m', 'init')
      g('switch', '-q', '-c', 'task/x')
      await t.put(sub, 'README.md', '# sub\n\n任务分支上的改动\n')
      g('commit', '-q', '-am', 'task work')
      // 仓库目录（main）里没有这个子仓库：如果去那里找，就发现不了未合入的分支
      await expect(fs.stat(join(t.repo, 'v6'))).rejects.toThrow()
      expect(await service(t).branchMerged('demo', 'task/x')).toBe(false)
      expect(await service(t).branchExists('demo', 'task/x')).toBe(true)
      g('switch', '-q', 'feature/x')
      g('merge', '-q', '--no-edit', 'task/x')
      expect(await service(t).branchMerged('demo', 'task/x')).toBe(true)
    },
    T
  )

  it('主工作目录尚未创建：只剩根仓库的 git 对象检查', async () => {
    const t = await split({ created: false })
    expect(await service(t).branchExists('demo', 'feature/x')).toBe(true)
    expect(await service(t).branchExists('demo', 'no-such-branch')).toBe(false)
  })
})

describe('V5 自动更新的脚本目录', () => {
  it('是主工作目录；两者相同的布局就是仓库目录；主工作目录尚未创建时报错、不回退仓库目录', async () => {
    const t = await split()
    expect(await updateScriptDir(t.cfg, defaultGit)).toBe(t.integration)
    expect(await updateScriptDir({ ...t.cfg, mainBranch: 'main' }, defaultGit)).toBe(t.repo)
    await expect(updateScriptDir({ ...t.cfg, mainBranch: 'develop', worktreeRoot: join(t.root, 'wt-none') }, defaultGit)).rejects.toThrow('主工作目录尚未创建')
  })
})
