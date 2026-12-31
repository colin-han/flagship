import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { realArtifactGitDeps, realGit, withArtifactLock } from '../../../src/main/artifacts/artifactGit'
import { cleanupProject } from '../../../src/main/git/projectCleanup'
import { readMounts, unmountSubRepos } from '../../../src/main/git/subRepoMounts'
import { SubRepoService, type SubRepoServiceDeps } from '../../../src/main/project/subRepoService'
import { WorktreeSetupService, type SetupResult } from '../../../src/main/git/worktreeSetup'
import type { AppPaths } from '../../../src/main/paths'
import type { NewEvent } from '../../../src/main/store/eventLog'
import type { ProjectConfig, SessionConfig } from '../../../src/shared/types'
import { both, it } from '../../helpers/realGit'
import { HEAVY_GIT_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

vi.setConfig({ testTimeout: HEAVY_GIT_TIMEOUT_MS, hookTimeout: HEAVY_GIT_TIMEOUT_MS })

/**
 * 主工作目录里补齐登记过的子仓库（TK-667）。子仓库本体在 reviewer 目录之外的仓库目录里没有时，从会话目录找它的本体：
 * 这里本体是 shared/web，worker 会话目录里是它的 worktree，工作分支 develop 被 reviewer 目录占着；主工作目录 repo 里没有它。
 */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

let tmp: string
let repo: string
let shared: string
let worker: string
let data: string
let cfg: ProjectConfig
let events: NewEvent[]
let svc: SubRepoService
let deps: SubRepoServiceDeps
let setups: WorktreeSetupService
/** 初始化命令：缺省立即成功，用例可换成卡住的 */
let initScript: (cwd: string) => Promise<SetupResult>
/** 主工作目录的锁这次拿不拿得到 */
let lockError: string | undefined

async function init(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'develop')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
}
async function commit(dir: string, file: string): Promise<string> {
  await writeFile(join(dir, file), `${file}\n`)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
  return git(dir, 'rev-parse', 'HEAD')
}
const web = (root: string): string => join(root, 'libs/web')
const target = (): string => web(repo)
const session = (role: string): SessionConfig => ({ role, model: 'm', modelProvider: 'claude-official', cwd: 'worktree' }) as SessionConfig
const told = (): string[] => events.map((e) => e.text ?? '')
const at = (dir: string): string => git(dir, 'rev-parse', 'HEAD')
/** 别处把改动合进工作分支（reviewer 目录里的可能已经被 app 切开） */
const advance = (file = 'next.txt'): Promise<string> => {
  const dir = web(join(tmp, 'wts', 'reviewer'))
  if (git(dir, 'branch', '--show-current') === '') git(dir, 'switch', '-q', 'develop')
  return commit(dir, file)
}

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'flagship-mounts-')))
  repo = join(tmp, 'repo')
  shared = join(tmp, 'shared', 'web')
  worker = join(tmp, 'wts', 'worker-1')
  data = join(tmp, 'appdata', 'projects', 'demo')
  events = []
  await init(repo)
  await writeFile(join(repo, '.gitignore'), 'libs/\n')
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-q', '-m', 'init')
  await init(shared)
  await commit(shared, 'a.txt')
  git(shared, 'switch', '-q', '--detach')
  await mkdir(join(worker, 'libs'), { recursive: true })
  await mkdir(join(tmp, 'wts', 'reviewer', 'libs'), { recursive: true })
  git(shared, 'worktree', 'add', '-q', '--detach', web(worker), 'develop')
  git(shared, 'worktree', 'add', '-q', web(join(tmp, 'wts', 'reviewer')), 'develop')
  await mkdir(data, { recursive: true })
  cfg = { slug: 'demo', name: 'Demo', repoPath: repo, mainBranch: 'develop', goal: '', worktreeRoot: join(tmp, 'wts'), subRepos: [{ path: 'libs/web' }], sessions: [session('worker-1'), session('reviewer')] }
  initScript = async () => ({ ok: true, logFile: '/l.log' })
  lockError = undefined
  setups = new WorktreeSetupService({ paths: { projectDir: () => data } as unknown as AppPaths, run: (o) => initScript(o.cwd), env: {} })
  deps = {
    gate: setups.gate,
    cfg: () => cfg,
    dir: data,
    git: realGit(),
    mainDir: async () => repo,
    sessionDir: async (s) => join(tmp, 'wts', s.role),
    sessionOf: () => undefined,
    lock: (fn) => (lockError === undefined ? withArtifactLock(repo, 'develop', fn, realArtifactGitDeps()) : Promise.reject(new Error(lockError))),
    appendEvent: async (e) => events.push(e),
    appActor: 'flagship'
  }
  svc = new SubRepoService(deps)
})
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('补齐主工作目录里的子仓库', () => {
  both('分支被别处占用：仍能挂上（不占分支），之后跟着工作分支更新', async () => {
    await svc.syncMounts()
    expect([at(target()), git(target(), 'branch', '--show-current')]).toEqual([at(web(worker)), ''])
    const tip = await advance()
    await svc.syncMounts()
    expect([at(target()), existsSync(join(target(), 'next.txt'))]).toEqual([tip, true])
    expect(events).toEqual([])
  })

  it('没登记的项目什么都不做', async () => {
    delete cfg.subRepos
    await svc.syncMounts()
    expect(existsSync(target())).toBe(false)
  })

  it('空目录当作缺失；目标已有其他内容：不动，只提示一次', async () => {
    await mkdir(target(), { recursive: true })
    await svc.syncMounts()
    expect(existsSync(join(target(), 'a.txt'))).toBe(true)

    await rm(target(), { recursive: true })
    await mkdir(target(), { recursive: true })
    await writeFile(join(target(), 'mine.txt'), '别动\n')
    await svc.syncMounts()
    await svc.syncMounts()
    expect(await readFile(join(target(), 'mine.txt'), 'utf8')).toBe('别动\n')
    expect(existsSync(join(target(), '.git'))).toBe(false)
    expect(told()).toHaveLength(1)
    expect(told()[0]).toContain('libs/web')
  })

  it('只有独立克隆、找不到子仓库的本体：不挂，提示原因', async () => {
    await rm(join(tmp, 'wts'), { recursive: true })
    git(shared, 'worktree', 'prune')
    await init(web(worker))
    await commit(web(worker), 'own.txt')
    await svc.syncMounts()
    expect(existsSync(target())).toBe(false)
    expect(told()[0]).toContain('仓库目录和主工作目录里也没有')
  })

  it('挂上的有未提交改动：不更新，提醒一次；清掉后继续更新', async () => {
    await svc.syncMounts()
    const before = at(target())
    await writeFile(join(target(), 'a.txt'), '改了\n')
    const tip = await advance()
    await svc.syncMounts()
    await svc.syncMounts()
    expect([at(target()), told().length]).toEqual([before, 1])
    expect(told()[0]).toContain('没提交')
    git(target(), 'checkout', '-q', '--', 'a.txt')
    await svc.syncMounts()
    expect(at(target())).toBe(tip)
  })

  it('原来就挂好的、以及脚本后来自己挂上的：一律不改', async () => {
    git(shared, 'worktree', 'add', '-q', '--detach', target(), 'develop')
    const before = at(target())
    await advance()
    await svc.syncMounts()
    expect(at(target())).toBe(before)

    git(shared, 'worktree', 'remove', target())
    await svc.syncMounts()
    // 脚本把 app 挂的换成自己的
    git(shared, 'worktree', 'remove', target())
    git(shared, 'worktree', 'add', '-q', '--detach', target(), before)
    await svc.syncMounts()
    expect([at(target()), events]).toEqual([before, []])
    expect(await unmountSubRepos(realGit(), await readMounts(data))).toEqual([])
    expect(existsSync(target())).toBe(true)
  })

  it('初始化脚本持有锁时等它结束，脚本挂上的归脚本', async () => {
    let release: (() => void) | undefined
    const script = withArtifactLock(repo, 'develop', async () => {
      await new Promise<void>((r) => (release = r))
      git(shared, 'worktree', 'add', '-q', '--detach', target(), 'develop')
    }, realArtifactGitDeps())
    const sync = svc.syncMounts()
    await waitFor(() => expect(release).toBeDefined())
    expect(existsSync(target())).toBe(false)
    release?.()
    await Promise.all([script, sync])
    await advance()
    const before = at(target())
    await svc.syncMounts()
    expect([at(target()), events]).toEqual([before, []])
  })

  it('卸掉 app 挂的：不留 worktree 登记；目录先被删掉的也清掉；有改动的保留', async () => {
    const listed = (): boolean => git(shared, 'worktree', 'list', '--porcelain').includes(target())
    await svc.syncMounts()
    await writeFile(join(target(), 'a.txt'), '改了\n')
    const kept = await unmountSubRepos(realGit(), await readMounts(data))
    expect([kept.map((m) => m.path), listed()]).toEqual([['libs/web'], true])
    await rm(target(), { recursive: true })
    expect(await unmountSubRepos(realGit(), kept)).toEqual([])
    expect(listed()).toBe(false)

    await svc.syncMounts()
    expect(listed()).toBe(true)
    expect(await unmountSubRepos(realGit(), await readMounts(data))).toEqual([])
    expect([existsSync(target()), listed()]).toEqual([false, false])
  })

  /** 在 app 挂的子仓库里提交（游离状态，不在任何分支上），之后工作区是干净的 */
  const commitLoose = async (): Promise<string> => {
    await svc.syncMounts()
    return commit(target(), 'loose.txt')
  }

  it('里面提交过、不在任何分支上：不卸掉', async () => {
    const loose = await commitLoose()
    const kept = await unmountSubRepos(realGit(), await readMounts(data))
    expect([kept.map((m) => m.path), at(target())]).toEqual([['libs/web'], loose])
  })

  it('里面还有别的仓库、或所在的 worktree 保留下来：不卸掉', async () => {
    await svc.syncMounts()
    const records = await readMounts(data)
    expect((await unmountSubRepos(realGit(), records, [repo])).length).toBe(1)
    await writeFile(join(repo, '.git', 'info', 'exclude'), '')
    await writeFile(join(shared, '.git', 'info', 'exclude'), 'inner/\n')
    await init(join(target(), 'inner'))
    expect((await unmountSubRepos(realGit(), records)).length).toBe(1)
    expect(existsSync(join(target(), 'inner'))).toBe(true)
  })

  it('删除项目（含删 worktree）：卸掉 app 挂的；有会丢提交的保留', async () => {
    const listed = (): boolean => git(shared, 'worktree', 'list', '--porcelain').includes(target())
    await svc.syncMounts()
    await cleanupProject(join(tmp, 'appdata'), cfg, { worktrees: true, branches: false })
    expect([existsSync(target()), listed()]).toEqual([false, false])

    await mkdir(data, { recursive: true })
    const loose = await commitLoose()
    await cleanupProject(join(tmp, 'appdata'), cfg, { worktrees: true, branches: false })
    expect(at(target())).toBe(loose)
  })

  it('巡检用的仓库目录：没挂进主工作目录的也能找到，带各自的工作分支；找不到子仓库的本体的列出但没有目录', async () => {
    cfg.subRepos = [{ path: 'libs/web', branch: 'develop' }, { path: 'libs/gone' }]
    const dirs = await svc.repoDirs()
    expect(dirs).toEqual([{ path: 'libs/web', dir: web(worker), branch: 'develop' }, { path: 'libs/gone', branch: cfg.mainBranch }])
  })
})

describe('补齐会话目录里的子仓库（TK-706）', () => {
  /** 加一个 worker，它的目录是主仓库的 worktree，里面还没有子仓库 */
  const addWorker = (role = 'worker-2'): string => {
    const dir = join(tmp, 'wts', role)
    git(repo, 'worktree', 'add', '-q', '--detach', dir)
    cfg.sessions = [...cfg.sessions, session(role)]
    return dir
  }
  const registered = (): string => git(shared, 'worktree', 'list', '--porcelain')

  both('缺的都补上、游离状态；之后工作分支前进，只有主工作目录里的跟着更新', async () => {
    const dir = addWorker()
    const first = at(web(worker))
    await svc.syncMounts({ reportFilled: true })
    expect([at(web(dir)), git(web(dir), 'branch', '--show-current'), at(target())]).toEqual([first, '', first])
    expect(told()).toHaveLength(1)
    expect(told()[0]).toContain('worker-2：`libs/web`')
    expect(told()[0]).toContain('主工作目录：`libs/web`')
    expect(told()[0]).toContain('没有安装依赖')
    const tip = await advance()
    await svc.syncMounts()
    expect([at(web(dir)), at(target())]).toEqual([first, tip])
    // 都齐全时不说
    await svc.syncMounts({ reportFilled: true })
    expect(told()).toHaveLength(1)
  })

  both('会话目录里已有的内容和提交完全不变', async () => {
    const dir = addWorker()
    const before = at(web(worker))
    await writeFile(join(web(worker), 'a.txt'), '改到一半\n')
    await mkdir(web(dir), { recursive: true })
    await writeFile(join(web(dir), 'mine.txt'), '别动\n')
    await advance()
    await svc.syncMounts()
    await svc.syncMounts()
    expect([at(web(worker)), await readFile(join(web(worker), 'a.txt'), 'utf8')]).toEqual([before, '改到一半\n'])
    expect([await readFile(join(web(dir), 'mine.txt'), 'utf8'), existsSync(join(web(dir), '.git'))]).toEqual(['别动\n', false])
    expect(told()).toHaveLength(1)
    expect(told()[0]).toContain('worker-2 目录里的子仓库 `libs/web`：目标位置已有其他内容')
  })

  it('没有工作分支、找不到子仓库的本体：逐个写明，其余照常补', async () => {
    const dir = addWorker()
    await init(join(tmp, 'wts', 'worker-1', 'libs', 'own'))
    cfg.subRepos = [{ path: 'libs/gone' }, { path: 'libs/own' }, { path: 'libs/web' }]
    await svc.syncMounts()
    expect(existsSync(join(web(dir), 'a.txt'))).toBe(true)
    expect(told().join('\n')).toContain('worker-2 目录里的子仓库 `libs/gone`：缺少它，但仓库目录和主工作目录里也没有')
    cfg.subRepos = [{ path: 'libs/web', branch: 'nope' }]
    await rm(web(dir), { recursive: true })
    await svc.syncMounts()
    expect(told().at(-1)).toContain('没有本地工作分支 nope，也找不到 origin 的默认分支')
    expect(existsSync(web(dir))).toBe(false)
  })

  it('目录不存在、或还不是 git 工作区：跳过', async () => {
    cfg.sessions = [...cfg.sessions, session('worker-9')]
    await svc.syncMounts()
    expect([existsSync(join(tmp, 'wts', 'worker-9')), events]).toEqual([false, []])
    expect(existsSync(web(join(tmp, 'wts', 'reviewer')))).toBe(true)
  })

  it('删除项目：补建的不留 worktree 登记；里面有改动时照常拦下', async () => {
    const dir = addWorker()
    await svc.syncMounts()
    await writeFile(join(web(dir), 'a.txt'), '改了\n')
    const blocked = await cleanupProject(join(tmp, 'appdata'), cfg, { worktrees: true, branches: false })
    expect([blocked.items.some((i) => !i.ok && i.target === dir), existsSync(join(web(dir), 'a.txt'))]).toEqual([true, true])

    git(web(dir), 'checkout', '-q', '--', 'a.txt')
    await mkdir(data, { recursive: true })
    await svc.syncMounts()
    await rm(join(dir, 'libs'), { recursive: true })
    await svc.syncMounts()
    await cleanupProject(join(tmp, 'appdata'), cfg, { worktrees: true, branches: false })
    expect([existsSync(dir), registered().includes(web(dir))]).toEqual([false, false])
  })
})

/** 一个可以从外面放行的等待点 */
const gateway = (): { reached: () => boolean; open: () => void; wait: () => Promise<void> } => {
  let hit = false
  let open = (): void => undefined
  const p = new Promise<void>((r) => (open = r))
  return { reached: () => hit, open: () => open(), wait: () => ((hit = true), p) }
}

describe('补建与 worktree 初始化错开（TK-707）', () => {
  const dir = (): string => join(tmp, 'wts', 'worker-2')
  const addSession = (): void => {
    cfg.sessions = [...cfg.sessions, session('worker-2')]
    cfg.worktreeSetup = { command: './setup.sh' }
  }
  const create = (): void => void git(repo, 'worktree', 'add', '-q', '--detach', dir())

  it('目录还在创建、初始化时跳过且不提示；初始化失败结束后补上', async () => {
    addSession()
    const script = gateway()
    initScript = async () => {
      await script.wait()
      return { ok: false, logFile: '/l.log', error: '退出码 1', timedOut: false }
    }
    const made = setups.ensure({ ensureWorktree: async () => (create(), 'created') }, cfg, session('worker-2'), { dir: dir() })
    await waitFor(() => expect(script.reached()).toBe(true))
    await svc.syncMounts({ reportFilled: true })
    expect([existsSync(web(dir())), existsSync(target())]).toEqual([false, true])
    expect(told().join('\n')).not.toContain('worker-2')
    script.open()
    await made
    await waitFor(() => expect(told().join('\n')).toContain('worker-2：`libs/web`'))
    expect(existsSync(join(web(dir()), 'a.txt'))).toBe(true)
  })

  it('正在补建某个目录时，它的初始化（手动重跑）等补建结束', async () => {
    addSession()
    create()
    const adding = gateway()
    const real = realGit()
    svc = new SubRepoService({
      ...deps,
      git: async (cwd: string, args: readonly string[]) => {
        if (args[0] === 'worktree' && args[1] === 'add' && args.includes(web(dir()))) await adding.wait()
        return real(cwd, args)
      }
    })
    const seen: boolean[] = []
    initScript = async (cwd) => (seen.push(existsSync(join(web(cwd), 'a.txt'))), { ok: true, logFile: '/l.log' })
    const sync = svc.syncMounts()
    await waitFor(() => expect(adding.reached()).toBe(true))
    const rerun = setups.run(cfg, session('worker-2'), dir())
    // 别的目录的初始化不受影响
    await setups.run(cfg, session('worker-1'), worker)
    expect(seen).toHaveLength(1)
    adding.open()
    await Promise.all([sync, rerun])
    expect(seen[1]).toBe(true)
  })
})

describe('同一原因不重复提示（TK-707）', () => {
  it('主工作目录这次没查成：保留原先记下的；解决后再出现会重新提示', async () => {
    await mkdir(target(), { recursive: true })
    await writeFile(join(target(), 'mine.txt'), '别动\n')
    await svc.syncMounts()
    lockError = '拿不到锁'
    await svc.syncMounts()
    lockError = undefined
    await svc.syncMounts()
    expect(told()).toHaveLength(2)

    await rm(target(), { recursive: true })
    await svc.syncMounts()
    await unmountSubRepos(realGit(), await readMounts(data))
    await mkdir(target(), { recursive: true })
    await writeFile(join(target(), 'mine.txt'), '别动\n')
    await svc.syncMounts()
    expect(told()).toHaveLength(3)
  })
})

describe('子仓库没有被主仓库忽略（TK-707）', () => {
  both('补建后不让会话目录变脏，删除项目不被误拦', async () => {
    git(repo, 'rm', '-q', '.gitignore')
    git(repo, 'commit', '-q', '-m', 'no ignore')
    const dir = join(tmp, 'wts', 'worker-2')
    git(repo, 'worktree', 'add', '-q', '--detach', dir)
    cfg.sessions = [...cfg.sessions, session('worker-2')]
    await svc.syncMounts()
    expect([git(dir, 'status', '--porcelain'), git(repo, 'status', '--porcelain')]).toEqual(['', ''])
    expect((await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8')).match(/^\/libs\/web$/gm)).toHaveLength(1)
    const report = await cleanupProject(join(tmp, 'appdata'), cfg, { worktrees: true, branches: false })
    expect(report.items.find((i) => i.target === dir)).toMatchObject({ ok: true })
  })

  it('写忽略规则失败：照样记下补建结果并继续更新，只提示原因（D-167）', async () => {
    git(repo, 'rm', '-q', '.gitignore')
    git(repo, 'commit', '-q', '-m', 'no ignore')
    // info 是个文件，写不了 info/exclude
    await rm(join(repo, '.git', 'info'), { recursive: true, force: true })
    await writeFile(join(repo, '.git', 'info'), '')
    await svc.syncMounts()
    expect((await readMounts(data)).map((m) => m.dir)).toEqual([target()])
    expect(told()).toEqual([expect.stringContaining('没能写进所在仓库的 .git/info/exclude')])
    const tip = await advance()
    await svc.syncMounts()
    expect(at(target())).toBe(tip)
  })
})
