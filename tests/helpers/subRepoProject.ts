import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { realGit } from '../../src/main/artifacts/artifactGit'
import { mountBeforeSetup } from '../../src/main/git/subRepoMounts'
import { WorktreeSetupService, type SetupResult } from '../../src/main/git/worktreeSetup'
import type { AppPaths } from '../../src/main/paths'
import { SubRepoService, type SubRepoServiceDeps } from '../../src/main/project/subRepoService'
import type { NewEvent } from '../../src/main/store/eventLog'
import type { ProjectConfig, SessionConfig } from '../../src/shared/types'

/** 带一个子仓库 libs/web 的合成项目：本体在仓库目录 repo 里（检出 other，工作分支 develop 没有被占用），两个 worker 的会话目录是主仓库的 worktree。 */
export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
export const web = (root: string): string => join(root, 'libs/web')
export const head = (dir: string): string => git(dir, 'rev-parse', 'HEAD')
export const branchOf = (dir: string): string => git(dir, 'branch', '--show-current')
export const session = (role: string): SessionConfig => ({ role, model: 'm', modelProvider: 'claude-official', cwd: 'worktree' }) as SessionConfig

export async function commit(dir: string, file: string, text = file): Promise<string> {
  await mkdir(dirname(join(dir, file)), { recursive: true })
  await writeFile(join(dir, file), `${text}\n`)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
  return head(dir)
}
export async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'develop')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
}

export interface SubRepoProject {
  tmp: string
  repo: string
  /** 会话目录 */
  dir: (role: string) => string
  data: string
  cfg: ProjectConfig
  events: NewEvent[]
  setups: WorktreeSetupService
  deps: SubRepoServiceDeps
  svc: SubRepoService
  /** 初始化脚本；缺省立即成功 */
  script: (cwd: string) => Promise<SetupResult>
  /** 正在工作的会话 */
  busy: Set<string>
  /** 工作分支前进一个提交 */
  advance: (file?: string) => Promise<string>
}

export async function subRepoProject(): Promise<SubRepoProject> {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'flagship-sub-')))
  const repo = join(tmp, 'repo')
  const data = join(tmp, 'data')
  const dir = (role: string): string => join(tmp, 'wts', role)
  await mkdir(data, { recursive: true })
  await initRepo(repo)
  await commit(repo, '.gitignore', 'libs/')
  await initRepo(web(repo))
  await commit(web(repo), '.gitignore', '.env')
  await commit(web(repo), 'a.txt')
  git(web(repo), 'switch', '-q', '-c', 'other')
  for (const r of ['worker-1', 'worker-2']) git(repo, 'worktree', 'add', '-q', '--detach', dir(r))
  const events: NewEvent[] = []
  const busy = new Set<string>()
  const p = {
    tmp, repo, dir, data, events, busy,
    cfg: { slug: 'demo', name: 'Demo', repoPath: repo, mainBranch: 'develop', goal: '', worktreeRoot: join(tmp, 'wts'), subRepos: [{ path: 'libs/web' }], sessions: [session('worker-1'), session('worker-2')] } as ProjectConfig,
    script: async () => ({ ok: true, logFile: '/l.log' })
  } as unknown as SubRepoProject
  p.setups = new WorktreeSetupService({
    paths: { projectDir: () => data } as unknown as AppPaths,
    run: (o) => p.script(o.cwd),
    env: {},
    prepare: async (cfg, _role, root, isMainWorkDir) => void (await mountBeforeSetup(realGit(), { root, isMainWorkDir, all: cfg.subRepos ?? [], mainBranch: cfg.mainBranch, places: await p.svc.places() }))
  })
  p.deps = {
    gate: p.setups.gate,
    cfg: () => p.cfg,
    dir: data,
    git: realGit(),
    mainDir: async () => repo,
    sessionDir: async (s) => dir(s.role),
    sessionOf: (name) => p.cfg.sessions.find((s) => `demo-${s.role}` === name),
    busy: (s) => busy.has(s.role),
    lock: (fn) => fn(),
    appendEvent: async (e) => events.push(e),
    appActor: 'flagship'
  }
  p.svc = new SubRepoService(p.deps)
  p.advance = async (file = 'next.txt') => {
    git(web(repo), 'switch', '-q', 'develop')
    const tip = await commit(web(repo), file)
    git(web(repo), 'switch', '-q', 'other')
    return tip
  }
  return p
}
