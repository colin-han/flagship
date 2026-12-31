import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import { WorktreeSetupService } from '../../../src/main/git/worktreeSetup'
import { APP_ACTOR, createProject, type CreateProjectDeps } from '../../../src/main/project/createProject'
import { mainBranchSetup } from '../../../src/main/project/mainBranchSetup'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { realNet } from '../../../src/main/git/repoBranch'
import { promptFilePath } from '../../../src/main/project/prompts'
import { resolveAppPaths, type AppPaths } from '../../../src/main/paths'
import { applyFixes, type PreflightDeps } from '../../../src/main/project/preflight'
import type { PreflightFixId } from '../../../src/shared/projectPreflight'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { ProjectStore, defaultSessions } from '../../../src/main/store/projectStore'
import type { ProjectConfig } from '../../../src/shared/types'
import { fillMissingIdentities } from '../../../src/shared/workerIdentity'
import { both, it, realOnly } from '../../helpers/realGit'

// 用例里 beforeEach 初始化真实 git 仓库、createProject 创建真实 worktree：见 tests/helpers/timeouts.ts。
vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })
// 初始化命令改走非登录 shell：登录 shell 会加载用户 profile（本机单次约 1~2 秒、随用户配置变化），曾让 worktreeSetup 用例在全量检查中间歇超时（TK-97）。
const NON_LOGIN_SHELL = ['-c']

const run = promisify(execFile)
const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let paths: AppPaths
let store: ProjectStore
let reconcile: ReturnType<typeof vi.fn<NonNullable<ReturnType<CreateProjectDeps['sessionsFor']>['reconcile']>>>
let trusted: string[]

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-create-')))
  repo = path.join(tmp, 'repo')
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await git(repo, 'commit', '--allow-empty', '-m', 'init')
  await git(repo, 'branch', 'develop')
  paths = resolveAppPaths({ appDataDir: path.join(tmp, 'data'), isPackaged: true })
  store = new ProjectStore(paths)
  reconcile = vi.fn(async () => undefined)
  trusted = []
})

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const project = (mainBranch = 'develop'): ProjectConfig => ({
  slug: 'demo',
  name: 'Demo',
  repoPath: repo,
  mainBranch,
  goal: '做一个演示项目',
  worktreeRoot: path.join(tmp, 'wts'),
  sessions: defaultSessions()
})

/** createProject 写入的配置 = 输入 + worker 编号与显示名（D-56） */
const saved = (cfg: ProjectConfig): ProjectConfig => {
  const ids = fillMissingIdentities(cfg)
  return { ...cfg, sessions: ids.sessions, nextWorkerId: ids.nextWorkerId }
}

const boards = new Map<string, BoardStore>()
const boardFor = (cfg: ProjectConfig): BoardStore => {
  const dir = paths.projectDir(cfg.slug)
  let b = boards.get(dir)
  if (!b) {
    b = new BoardStore(dir, new EventLog(dir))
    boards.set(dir, b)
  }
  return b
}

const deps = (): CreateProjectDeps => ({
  paths,
  store,
  boardFor,
  sessionsFor: () => ({ reconcile }),
  ensureTrusted: async (dir) => {
    trusted.push(dir)
  }
})

const exists = async (p: string): Promise<boolean> =>
  fs.stat(p).then(
    () => true,
    () => false
  )

describe('createProject + worktreeSetup', () => {
  realOnly('配置了初始化命令：每个新建 worktree 中真实执行一次，标记文件与日志可查；结果交给 reconcile；再次创建不重跑', async () => {
    const cfg: ProjectConfig = {
      ...project(),
      worktreeSetup: { command: 'echo "$FLAGSHIP_ROLE@$FLAGSHIP_PROJECT ci=$CI" > .setup-marker && echo hello-log' }
    }
    const svc = new WorktreeSetupService({ paths, env: process.env, shellArgs: NON_LOGIN_SHELL })
    await createProject(cfg, { ...deps(), setup: svc })
    for (const role of ['architect', 'worker-1']) {
      const marker = path.join(tmp, 'wts', role, '.setup-marker')
      expect((await fs.readFile(marker, 'utf8')).trim()).toBe(`${role}@demo ci=1`)
    }
    const results = reconcile.mock.calls[0][0] ?? {}
    // triage / task-manager 的工作目录是主工作目录（TK-49）：主工作目录 worktree 也会创建并初始化；
    // 两个会话共用同一个目录，初始化只在首次创建（triage）时跑一次，task-manager 复用、不重跑
    expect(Object.keys(results).sort()).toEqual(['architect', 'reviewer', 'triage', 'worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5'])
    // reviewer 的 worktree（TK-514：reviewer 在自己的 worktree 合并）也会初始化
    expect((await fs.readFile(path.join(tmp, 'wts', 'reviewer', '.setup-marker'), 'utf8')).trim()).toBe('reviewer@demo ci=1')
    expect((await fs.readFile(path.join(tmp, 'wts', 'integration', '.setup-marker'), 'utf8')).trim()).toBe('triage@demo ci=1')
    const first = results['architect']
    expect(first?.ok).toBe(true)
    expect(await fs.readFile(first?.logFile ?? '', 'utf8')).toContain('hello-log')
    expect(first?.logFile).toContain(path.join('projects', 'demo', 'logs', 'worktree-setup-architect-'))
    // 已存在的 worktree 不重跑：删掉标记后再次创建，标记不会重新出现
    const marker = path.join(tmp, 'wts', 'architect', '.setup-marker')
    await fs.rm(marker)
    reconcile.mockClear()
    await createProject(cfg, { ...deps(), setup: svc })
    expect(await exists(marker)).toBe(false)
    expect(reconcile.mock.calls[0][0]).toEqual({})
  })

  realOnly('初始化命令失败不阻止项目创建：失败结果交给 reconcile', async () => {
    const cfg: ProjectConfig = { ...project(), worktreeSetup: { command: 'echo boom; exit 7' } }
    await createProject(cfg, { ...deps(), setup: new WorktreeSetupService({ paths, env: process.env, shellArgs: NON_LOGIN_SHELL }) })
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0][0]?.['architect']).toMatchObject({ ok: false, error: '退出码 7' })
    expect((await store.get('demo'))?.worktreeSetup?.command).toContain('exit 7')
  })
})

describe('createProject', () => {
  it('createProject aborts before writing when branch missing', async () => {
    await expect(createProject(project('nope'), deps())).rejects.toThrow(/nope/)
    expect(await store.list()).toEqual([])
    expect(await exists(paths.projectDir('demo'))).toBe(false)
    expect(await exists(path.join(tmp, 'wts'))).toBe(false)
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('rejects an invalid slug before touching git', async () => {
    await expect(createProject({ ...project(), slug: 'Bad Slug' }, deps())).rejects.toThrow(/Bad Slug/)
    expect(await store.list()).toEqual([])
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('会话不能用合并目录的名字；已有项目里叫这个名字的不受影响', async () => {
    const cfg = project()
    const named: ProjectConfig = { ...cfg, sessions: [...cfg.sessions, { role: 'merge', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }] }
    await expect(createProject(named, deps())).rejects.toThrow('merge 是保留名')
    expect(await store.get('demo')).toBeUndefined()
    await store.save(named)
    expect((await store.get('demo'))?.sessions.some((s) => s.role === 'merge')).toBe(true)
  })

  it('aborts before writing when the repo is not trusted', async () => {
    const d = deps()
    d.ensureTrusted = async () => {
      throw new Error('请在仓库运行一次 claude')
    }
    await expect(createProject(project(), d)).rejects.toThrow(/claude/)
    expect(await store.list()).toEqual([])
    expect(reconcile).not.toHaveBeenCalled()
  })

  both('creates worktrees, saves config, writes prompts, then reconciles', async () => {
    const cfg = project()
    await createProject(cfg, deps())
    expect(trusted).toEqual([repo])
    const got = await store.get('demo')
    expect(got).toEqual(saved(cfg))
    // 新项目直接分配编号：Architect → W-0，worker-N → W-N；显示名按模型
    expect(got?.sessions.filter((s) => s.workerId !== undefined).map((s) => [s.role, s.workerId, s.displayName])).toEqual([
      ['architect', 0, 'Architect'],
      ['worker-1', 1, 'W-OPUS-1'],
      ['worker-2', 2, 'W-SONNET-1'],
      ['worker-3', 3, 'W-SONNET-2'],
      ['worker-4', 4, 'W-HAIKU-1'],
      ['worker-5', 5, 'W-HAIKU-2']
    ])
    expect(got?.nextWorkerId).toBe(6)
    expect(await git(path.join(tmp, 'wts', 'architect'), 'branch', '--show-current')).toBe('demo/architect')
    expect(await git(path.join(tmp, 'wts', 'worker-1'), 'branch', '--show-current')).toBe('demo/worker-1')
    expect(await git(path.join(tmp, 'wts', 'reviewer'), 'branch', '--show-current')).toBe('demo/reviewer')
    // 主工作目录（TK-49）：triage / task-manager 的工作目录是它，创建项目时就从主工作分支建出（检出主工作分支）
    expect(await exists(path.join(tmp, 'wts', 'integration'))).toBe(true)
    expect(await git(path.join(tmp, 'wts', 'integration'), 'branch', '--show-current')).toBe(cfg.mainBranch)
    for (const s of cfg.sessions) {
      const text = await fs.readFile(promptFilePath(paths.projectDir('demo'), s.role), 'utf8')
      expect(text).toContain(`demo-${s.role}`)
      expect(text).not.toContain('{{')
    }
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('re-running succeeds after agents switched their own worktrees to task branches', async () => {
    await createProject(project(), deps())
    await git(path.join(tmp, 'wts', 'worker-1'), 'switch', '-c', 'task/TK-1-a')
    await git(path.join(tmp, 'wts', 'architect'), 'switch', '-c', 'task/TK-2-b')
    await expect(createProject(project(), deps())).resolves.toBeUndefined()
    expect(await git(path.join(tmp, 'wts', 'worker-1'), 'branch', '--show-current')).toBe('task/TK-1-a')
    expect(reconcile).toHaveBeenCalledTimes(2)
  })

  it('integration worktree stays strict: a wrong branch there still fails（旧配置 reviewer cwd=integration）', async () => {
    const legacy = (): ProjectConfig => ({ ...project(), sessions: project().sessions.map((s) => (s.role === 'reviewer' ? { ...s, cwd: 'integration' as const } : s)) })
    await createProject(legacy(), deps())
    await git(path.join(tmp, 'wts', 'integration'), 'switch', '-c', 'oops')
    await expect(createProject(legacy(), deps())).rejects.toThrow(/integration|develop/)
  })

  it('预检补全后创建项目（仓库目录检出 main、主工作分支是 develop）：补全提交在 develop 上；创建结束时仓库目录没有改动，主工作目录干净、检出主工作分支（本机看板 TK-50）', async () => {
    const head = await git(repo, 'rev-parse', 'HEAD')
    const preflightDeps: PreflightDeps = { usedBy: async () => [], claude: async () => ({ available: true }) }
    await applyFixes({ repoPath: repo, mainBranch: 'develop', worktreeRoot: path.join(tmp, 'wts') }, ['gitignore', 'claudeMd'], { name: 'Demo' }, preflightDeps)
    const integration = path.join(tmp, 'wts', 'integration')
    // 有会话用主工作目录：创建流程复用预检时建好的那个 worktree，不再另建
    const cfg: ProjectConfig = { ...project(), sessions: project().sessions.map((s) => (s.role === 'architect' ? { ...s, cwd: 'integration' as const } : s)) }
    await createProject(cfg, deps())
    expect(await git(path.join(tmp, 'wts', 'worker-1'), 'branch', '--show-current')).toBe('demo/worker-1')
    expect(await exists(path.join(tmp, 'wts', 'architect'))).toBe(false) // Architect 用主工作目录，不再有自己的 worktree
    expect(await git(integration, 'branch', '--show-current')).toBe('develop')
    expect(await git(integration, 'status', '--porcelain')).toBe('')
    expect(await git(integration, 'rev-list', '--count', 'main..develop')).toBe('1')
    // 仓库目录：还在 main 上，历史与工作区都没变
    expect(await git(repo, 'branch', '--show-current')).toBe('main')
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(await git(repo, 'status', '--porcelain')).toBe('')
    expect(await exists(path.join(repo, 'CLAUDE.md'))).toBe(false)
  })

  describe('TK-519 与 TK-50 叠加：主工作分支还不存在、仓库目录检出的是别的分支', () => {
    const preflightDeps: PreflightDeps = { usedBy: async () => [], claude: async () => ({ available: true }) }
    const files: PreflightFixId[] = ['gitignore', 'claudeMd']
    /** Architect 用主工作目录的配置（主工作分支 feature/y） */
    const cfgOf = (): ProjectConfig => ({ ...project('feature/y'), sessions: project('feature/y').sessions.map((s) => (s.role === 'architect' ? { ...s, cwd: 'integration' as const } : s)) })
    const req = (): { repoPath: string; mainBranch: string; worktreeRoot: string } => ({ repoPath: repo, mainBranch: 'feature/y', worktreeRoot: path.join(tmp, 'wts') })
    /** 主工作目录：检出主工作分支 feature/y，里面有补全提交（相对基线 trunk 多一个提交），工作区干净；仓库目录（main）没有被动过 */
    const landed = async (head: string): Promise<void> => {
      const integration = path.join(tmp, 'wts', 'integration')
      expect(await git(integration, 'branch', '--show-current')).toBe('feature/y')
      expect(await git(integration, 'rev-list', '--count', 'trunk..feature/y')).toBe('1')
      expect(await git(integration, 'show', '--name-only', '--format=', 'HEAD')).toBe('.gitignore\nCLAUDE.md')
      expect(await git(integration, 'status', '--porcelain')).toBe('')
      expect(await exists(path.join(integration, 'CLAUDE.md'))).toBe(true)
      expect(await git(repo, 'branch', '--show-current')).toBe('main')
      expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
      expect(await git(repo, 'status', '--porcelain')).toBe('')
      expect(await exists(path.join(repo, 'CLAUDE.md'))).toBe(false)
    }

    it('先预检补全、再创建项目：主工作分支按用户选的基线创建，补全落在主工作目录；创建时复用这个主工作目录', async () => {
      const head = await git(repo, 'rev-parse', 'HEAD')
      await git(repo, 'branch', 'trunk')
      // 预检面板把用户选的基线传给补全：主工作分支 feature/y 作为前提从 trunk 创建
      const done = await applyFixes(req(), files, { name: 'Demo', base: 'trunk' }, preflightDeps)
      expect(done[0]).toBe('已从 trunk 创建分支 feature/y')
      await landed(head)
      // 用户确认「从 trunk 创建」后点创建：分支已存在，不再报 BRANCH_MISSING
      await createProject(cfgOf(), deps(), { createMainBranchFrom: 'trunk' })
      expect(await git(path.join(tmp, 'wts', 'worker-1'), 'branch', '--show-current')).toBe('demo/worker-1')
      await landed(head)
    })

    it('先创建项目、再预检补全：创建时给出基线候选，主工作分支按所选基线建出、主工作目录随之创建，之后的补全落在它上面', async () => {
      const head = await git(repo, 'rev-parse', 'HEAD')
      await git(repo, 'branch', 'trunk')
      // 主工作分支不存在：界面据此让用户选「从哪个分支创建」
      await expect(createProject(cfgOf(), deps())).rejects.toMatchObject({ code: 'BRANCH_MISSING', branch: 'feature/y', bases: { branches: expect.arrayContaining(['main', 'develop', 'trunk']), suggested: 'develop' } })
      expect(await exists(path.join(tmp, 'wts'))).toBe(false)
      await createProject(cfgOf(), deps(), { createMainBranchFrom: 'trunk' })
      // 创建流程结束时：主工作目录已从 feature/y 建出（还没有 CLAUDE.md），仓库目录没有留下改动
      const integration = path.join(tmp, 'wts', 'integration')
      expect(await git(integration, 'branch', '--show-current')).toBe('feature/y')
      expect(await exists(path.join(integration, 'CLAUDE.md'))).toBe(false)
      expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
      expect(await git(repo, 'status', '--porcelain')).toBe('')
      // 之后在预检里补全：提交落在主工作目录的主工作分支上
      await applyFixes(req(), files, { name: 'Demo' }, preflightDeps)
      await landed(head)
    })
  })

  it('dev mode uses <slug>-dev/<role> worktree branches so dev and prod never share them', async () => {
    const devPaths = resolveAppPaths({ appDataDir: path.join(tmp, 'data'), isPackaged: false })
    const d = { ...deps(), paths: devPaths, store: new ProjectStore(devPaths) }
    await createProject(project(), d)
    expect(await git(path.join(tmp, 'wts', 'architect'), 'branch', '--show-current')).toBe('demo-dev/architect')
    expect(await git(path.join(tmp, 'wts', 'worker-1'), 'branch', '--show-current')).toBe('demo-dev/worker-1')
  })

  it('refuses to overwrite an existing project with a different repo or main branch', async () => {
    await createProject(project(), deps())
    await git(repo, 'branch', 'other')
    await expect(createProject(project('other'), deps())).rejects.toThrow(/已存在/)
    const otherRepo = { ...project(), repoPath: path.join(tmp, 'elsewhere') }
    await expect(createProject(otherRepo, deps())).rejects.toThrow(/已存在/)
    expect(await store.get('demo')).toEqual(saved(project()))
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('unknown Model Provider fails before writing anything', async () => {
    const cfg = project()
    cfg.sessions = cfg.sessions.map((s) => (s.role === 'reviewer' ? { ...s, modelProvider: 'nope' } : s))
    await expect(createProject(cfg, deps())).rejects.toThrow(/nope/)
    expect(await store.list()).toEqual([])
    expect(await exists(path.join(tmp, 'wts'))).toBe(false)
  })

  it('createProject creates D-1 once', async () => {
    await createProject(project(), deps())
    await createProject(project(), deps())
    const list = await boardFor(project()).listDiscussions()
    expect(list.map((d) => d.id)).toEqual(['D-1'])
    const d1 = list[0]
    expect(d1.title).toBe('requirement')
    expect(d1.status).toBe('discussing')
    expect(d1.createdBy).toBe(APP_ACTOR)
    expect(d1.linkedDocs).toEqual(['docs/requirements/'])
    expect(d1.subscribers).toContain('demo-architect')
    expect(d1.body).toContain('做一个演示项目')
    expect(reconcile).toHaveBeenCalledTimes(2)
  })

  describe('首批内容（建项目助手，TK-472）', () => {
    const seed = {
      requirement: '# 需求初稿\n\n做一个演示',
      discussions: [{ title: '技术选型', body: '要不要用 X' }],
      tasks: [{ title: '搭骨架', body: '## 背景\n…', priority: 'P0' as const, level: 4 as const }]
    }

    it('全新项目：D-1 用需求初稿，写入首批话题与任务；重复调用不重复写', async () => {
      await createProject(project(), deps(), { seed })
      await createProject(project(), deps(), { seed })
      const board = boardFor(project())
      const ds = await board.listDiscussions()
      expect(ds.map((d) => d.id)).toEqual(['D-1', 'D-2'])
      expect(ds[0].body).toContain('# 需求初稿')
      expect(ds[1]).toMatchObject({ title: '技术选型', createdBy: 'user', status: 'discussing' })
      expect(ds[1].subscribers).toEqual(['demo-architect'])
      const ts = await board.listTasks()
      expect(ts).toHaveLength(1)
      expect(ts[0]).toMatchObject({ id: 'TK-1', title: '搭骨架', priority: 'P0', level: 4, status: 'todo', createdBy: 'user' })
    })

    it('不合法的首批内容在写任何文件之前失败', async () => {
      const bad = { ...seed, tasks: [{ ...seed.tasks[0], title: '  ' }] }
      await expect(createProject(project(), deps(), { seed: bad })).rejects.toThrow(/标题不能为空/)
      expect(await store.list()).toEqual([])
      expect(await exists(paths.projectDir('demo'))).toBe(false)
    })

    it('写首批内容中途失败：回滚项目数据目录，不留半截项目，之后可重试', async () => {
      const failing = (): CreateProjectDeps => ({
        ...deps(),
        boardFor: (cfg) => {
          const b = boardFor(cfg)
          return {
            listDiscussions: () => b.listDiscussions(),
            createDiscussion: (i) => b.createDiscussion(i),
            subscribe: (id, s) => b.subscribe(id, s),
            createTask: async () => {
              throw new Error('磁盘写满')
            }
          }
        }
      })
      await expect(createProject(project(), failing(), { seed })).rejects.toThrow(/磁盘写满/)
      expect(await store.list()).toEqual([])
      expect(await exists(paths.projectDir('demo'))).toBe(false)
      expect(reconcile).not.toHaveBeenCalled()
      boards.clear()
      await createProject(project(), deps(), { seed })
      expect((await boardFor(project()).listTasks()).map((t) => t.title)).toEqual(['搭骨架'])
    })

    it('已有项目再次创建：不写首批内容，失败也不删项目数据目录', async () => {
      await createProject(project(), deps())
      await createProject(project(), deps(), { seed })
      expect((await boardFor(project()).listDiscussions()).map((d) => d.id)).toEqual(['D-1'])
      expect(await boardFor(project()).listTasks()).toEqual([])
    })
  })

  describe('missing main branch', () => {
    const branchList = (name: string): Promise<string> => git(repo, 'branch', '--list', name)

    it('without the option throws BRANCH_MISSING and creates nothing', async () => {
      await expect(createProject(project('newbranch'), deps())).rejects.toMatchObject({
        code: 'BRANCH_MISSING',
        branch: 'newbranch'
      })
      expect(await branchList('newbranch')).toBe('')
      expect(await store.list()).toEqual([])
      expect(await exists(paths.projectDir('demo'))).toBe(false)
      expect(await exists(path.join(tmp, 'wts'))).toBe(false)
    })

    it('with the option creates the branch from main and the project', async () => {
      await createProject(project('newbranch'), deps(), { createMainBranchFrom: 'main' })
      expect(await git(repo, 'rev-parse', 'newbranch')).toBe(await git(repo, 'rev-parse', 'main'))
      expect(await store.get('demo')).toEqual(saved(project('newbranch')))
      expect(await git(path.join(tmp, 'wts', 'architect'), 'rev-parse', 'HEAD')).toBe(await git(repo, 'rev-parse', 'newbranch'))
      expect(reconcile).toHaveBeenCalledTimes(1)
    })

    it('基线不是 main：从所选分支创建，项目正常创建（TK-519）', async () => {
      await git(repo, 'branch', '-m', 'main', 'master')
      await git(repo, 'switch', 'master')
      await createProject(project('feature/demo'), deps(), { createMainBranchFrom: 'master' })
      expect(await git(repo, 'rev-parse', 'feature/demo')).toBe(await git(repo, 'rev-parse', 'master'))
      expect(await store.get('demo')).toEqual(saved(project('feature/demo')))
    })

    it('BRANCH_MISSING 带基线候选，界面据此选「从哪个分支创建」（TK-519）', async () => {
      await git(repo, 'branch', '-m', 'main', 'master')
      await expect(createProject(project('feature/demo'), deps())).rejects.toMatchObject({
        code: 'BRANCH_MISSING',
        bases: { suggested: expect.any(String), branches: expect.arrayContaining(['master']) }
      })
    })

    it('main missing too: errors and creates nothing', async () => {
      await git(repo, 'branch', '-m', 'main', 'trunk')
      await expect(createProject(project('newbranch'), deps(), { createMainBranchFrom: 'main' })).rejects.toThrow(/main/)
      expect(await branchList('newbranch')).toBe('')
      expect(await store.list()).toEqual([])
      expect(await exists(paths.projectDir('demo'))).toBe(false)
      expect(await exists(path.join(tmp, 'wts'))).toBe(false)
    })

    it('does not create the branch when the trust check fails', async () => {
      const d = deps()
      d.ensureTrusted = async () => {
        throw new Error('请在仓库运行一次 claude')
      }
      await expect(createProject(project('newbranch'), d, { createMainBranchFrom: 'main' })).rejects.toThrow(/claude/)
      expect(await branchList('newbranch')).toBe('')
    })

    it('does not create the branch on slug conflict', async () => {
      await createProject(project(), deps())
      await expect(createProject(project('newbranch'), deps(), { createMainBranchFrom: 'main' })).rejects.toThrow(/已存在/)
      expect(await branchList('newbranch')).toBe('')
    })
  })
})

describe('创建时查远端有没有主工作分支（D-169）', () => {
  const git0 = realGit()
  const setup = (cfg: ProjectConfig, lastFetch = false): CreateProjectDeps => ({ ...deps(), mainBranch: mainBranchSetup({ git: git0, net: realNet(git0) }, cfg, lastFetch) })
  const cfgOf = (): ProjectConfig => project('work')
  let up: string
  beforeEach(async () => {
    up = path.join(tmp, 'up')
    await fs.mkdir(up)
    await git(up, 'init', '-b', 'main')
    await git(up, 'config', 'user.name', 'Test')
    await git(up, 'config', 'user.email', 'test@example.com')
    await git(up, 'commit', '--allow-empty', '-m', 'up')
    await git(repo, 'remote', 'add', 'origin', up)
  })

  it('本地没有、远端有：直接用远端的，不问从哪个分支新建；用户给了基线也以远端为准', async () => {
    await git(up, 'branch', 'work')
    await createProject(cfgOf(), setup(cfgOf()), { createMainBranchFrom: 'main' })
    expect(await git(repo, 'rev-parse', 'work')).toBe(await git(up, 'rev-parse', 'work'))
  })

  it('本地和远端都没有：照旧让用户选从哪个分支新建', async () => {
    await expect(createProject(cfgOf(), setup(cfgOf()))).rejects.toMatchObject({ code: 'BRANCH_MISSING' })
    await createProject(cfgOf(), setup(cfgOf()), { createMainBranchFrom: 'develop' })
    expect(await git(repo, 'rev-parse', 'work')).toBe(await git(repo, 'rev-parse', 'develop'))
  })

  it('连不上、要选远端、两边各有新提交：都不创建，什么也没改；选了按上次拉取的结果继续后可以创建', async () => {
    await git(repo, 'remote', 'add', 'gone', path.join(tmp, 'nowhere'))
    const gone = { ...cfgOf(), remote: 'gone' }
    await expect(createProject(gone, setup(gone), { createMainBranchFrom: 'main' })).rejects.toMatchObject({ code: 'REMOTE_UNREACHABLE' })
    const nope = { ...cfgOf(), remote: 'nope' }
    await expect(createProject(nope, setup(nope))).rejects.toMatchObject({ code: 'REMOTE_CHOICE', remotes: ['gone', 'origin'] })
    await git(repo, 'branch', 'work')
    await git(up, 'branch', 'work')
    await expect(createProject(cfgOf(), setup(cfgOf()))).rejects.toThrow('各有新提交')
    expect(await exists(path.join(tmp, 'wts'))).toBe(false)
    expect(await store.list()).toEqual([])
    await createProject(gone, setup(gone, true))
    expect(await exists(path.join(tmp, 'wts', 'worker-1'))).toBe(true)
  })

  it('预检补全建主工作分支：远端有就用远端的；连不上时不从基线新建', async () => {
    const files: PreflightFixId[] = ['createMainBranch']
    const pre = (cfg: ProjectConfig): PreflightDeps => ({ usedBy: async () => [], claude: async () => ({ available: true }), mainBranch: setup(cfg).mainBranch })
    const gone = { ...cfgOf(), remote: 'gone' }
    await git(repo, 'remote', 'add', 'gone', path.join(tmp, 'nowhere'))
    await expect(applyFixes(cfgOf(), files, { name: 'Demo', base: 'main' }, pre(gone))).rejects.toThrow('连不上远端 gone')
    expect(await git(repo, 'branch', '--list', 'work')).toBe('')
    await git(up, 'branch', 'work')
    expect(await applyFixes(cfgOf(), files, { name: 'Demo', base: 'main' }, pre(cfgOf()))).toEqual(['已用 origin 上的 work 建好本地分支'])
  })
})
