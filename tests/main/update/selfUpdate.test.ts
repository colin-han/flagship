import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateStatus } from '../../../src/shared/ipc'
import type { ProjectConfig } from '../../../src/shared/types'
import {
  checkForUpdate,
  installEnv,
  installLogName,
  runInstall,
  SelfUpdater,
  type GitRunner,
  type SpawnFn
} from '../../../src/main/update/selfUpdate'
import { loadSettings } from '../../../src/main/appController'
import { mkdir, writeFile } from 'node:fs/promises'

const BUILD = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)

function fakeGit(head: string, count: string | Error = '3'): { git: GitRunner; calls: string[][] } {
  const calls: string[][] = []
  const git: GitRunner = (_cwd, args) => {
    calls.push(args)
    if (args[0] === 'rev-parse') return Promise.resolve(`${head}\n`)
    if (count instanceof Error) return Promise.reject(count)
    return Promise.resolve(`${count}\n`)
  }
  return { git, calls }
}

describe('checkForUpdate', () => {
  it('主工作分支领先时返回提交数，并比较 build..branch', async () => {
    const { git, calls } = fakeGit(HEAD, '3')
    expect(await checkForUpdate({ build: BUILD, repoPath: '/r', branch: 'develop', git })).toEqual({ behind: 3, branch: 'develop' })
    expect(calls).toEqual([
      ['rev-parse', '--verify', 'develop^{commit}'],
      ['rev-list', '--count', `${BUILD}..develop`]
    ])
  })

  it('提交相同时不提示，也不再计数', async () => {
    const { git, calls } = fakeGit(BUILD)
    expect(await checkForUpdate({ build: BUILD, repoPath: '/r', branch: 'develop', git })).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('构建提交未知（dev / 取不到）时不调用 git、不提示', async () => {
    const { git, calls } = fakeGit(HEAD)
    expect(await checkForUpdate({ build: 'unknown', repoPath: '/r', branch: 'develop', git })).toBeNull()
    expect(await checkForUpdate({ build: '', repoPath: '/r', branch: 'develop', git })).toBeNull()
    expect(calls).toEqual([])
  })

  it('领先 0 个提交或结果无法解析时不提示；git 失败向上抛出', async () => {
    expect(await checkForUpdate({ build: BUILD, repoPath: '/r', branch: 'd', git: fakeGit(HEAD, '0').git })).toBeNull()
    expect(await checkForUpdate({ build: BUILD, repoPath: '/r', branch: 'd', git: fakeGit(HEAD, 'x').git })).toBeNull()
    await expect(
      checkForUpdate({ build: BUILD, repoPath: '/r', branch: 'd', git: fakeGit(HEAD, new Error('bad object')).git })
    ).rejects.toThrow('bad object')
  })
})

describe('installEnv / installLogName', () => {
  it('补全 PATH（volta / homebrew）并要求脚本不退出当前 app', () => {
    const env = installEnv({ PATH: '/usr/bin' }, '/Users/x')
    expect(env.PATH?.split(':')).toEqual(['/usr/bin', '/Users/x/.volta/bin', '/opt/homebrew/bin', '/usr/local/bin', '/bin'])
    expect(env.FLAGSHIP_INSTALL_SKIP_QUIT).toBe('1')
  })

  it('日志文件名带时间', () => {
    expect(installLogName(new Date(2026, 10, 13, 9, 5, 7))).toBe('install-20261113-090507.log')
  })
})

function fakeSpawn(code: number | null, record: { cmd?: string; args?: string[]; cwd?: string } = {}): SpawnFn {
  return (cmd, args, opts) => {
    Object.assign(record, { cmd, args, cwd: opts.cwd })
    const child = new EventEmitter()
    setTimeout(() => child.emit('close', code), 0)
    return child as never
  }
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-update-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('runInstall', () => {
  it('在仓库目录运行 install-local.sh <分支>，成功时返回日志路径', async () => {
    const rec: { cmd?: string; args?: string[]; cwd?: string } = {}
    const r = await runInstall({ repoPath: '/repo', branch: 'develop', logDir: join(dir, 'logs'), now: new Date(2026, 0, 2, 3, 4, 5), spawn: fakeSpawn(0, rec) })
    expect(rec).toEqual({ cmd: 'bash', args: ['scripts/install-local.sh', 'develop'], cwd: '/repo' })
    expect(r).toEqual({ status: 'done', logFile: join(dir, 'logs', 'install-20260102-030405.log') })
    expect(await readFile(join(dir, 'logs', 'install-20260102-030405.log'), 'utf8')).toBe('')
  })

  it('非零退出码返回失败并带日志路径', async () => {
    const r = await runInstall({ repoPath: '/repo', branch: 'develop', logDir: dir, spawn: fakeSpawn(2) })
    expect(r).toMatchObject({ status: 'failed', error: '安装脚本退出码 2' })
    expect(r.status === 'failed' && r.logFile?.startsWith(dir)).toBe(true)
  })

  it('启动子进程失败也返回失败（不抛）', async () => {
    const spawn: SpawnFn = () => {
      throw new Error('spawn bash ENOENT')
    }
    expect(await runInstall({ repoPath: '/repo', branch: 'd', logDir: dir, spawn })).toMatchObject({ status: 'failed', error: 'spawn bash ENOENT' })
  })
})

const project = (extra: Partial<ProjectConfig> = {}): ProjectConfig => ({
  slug: 'flagship',
  name: 'F',
  repoPath: '/repo',
  mainBranch: 'develop',
  goal: '',
  worktreeRoot: '/wt',
  sessions: [],
  ...extra
})

function updater(over: Partial<ConstructorParameters<typeof SelfUpdater>[0]> = {}): { u: SelfUpdater; changes: (UpdateStatus | null)[]; errors: string[] } {
  const changes: (UpdateStatus | null)[] = []
  const errors: string[] = []
  const u = new SelfUpdater({
    enabled: true,
    build: BUILD,
    getProject: () => Promise.resolve(project()),
    logDir: dir,
    onChange: (s) => void changes.push(s),
    confirm: () => Promise.resolve(true),
    git: fakeGit(HEAD, '2').git,
    spawn: fakeSpawn(0),
    onError: (m) => void errors.push(m),
    ...over
  })
  return { u, changes, errors }
}

describe('SelfUpdater', () => {
  it('领先时发出状态，状态不变不重复通知，追平后变回 null', async () => {
    let head = HEAD
    const git: GitRunner = (_c, args) => Promise.resolve(args[0] === 'rev-parse' ? head : '2')
    const { u, changes } = updater({ git })
    await u.refresh()
    await u.refresh()
    expect(changes).toEqual([{ behind: 2, branch: 'develop' }])
    expect(u.status).toEqual({ behind: 2, branch: 'develop' })
    head = BUILD
    await u.refresh()
    expect(changes).toEqual([{ behind: 2, branch: 'develop' }, null])
  })

  it('dev 模式（enabled=false）不检查、不提示', async () => {
    const { git, calls } = fakeGit(HEAD)
    const { u, changes } = updater({ enabled: false, git })
    u.start()
    await u.refresh()
    u.stop()
    expect(calls).toEqual([])
    expect(changes).toEqual([])
  })

  it('找不到自身项目时无状态；git 出错保留上次状态且同一错误只报告一次', async () => {
    const none = updater({ getProject: () => Promise.resolve(undefined) })
    await none.u.refresh()
    expect(none.u.status).toBeNull()

    const { u, errors } = updater()
    await u.refresh()
    const failing = updater({ git: fakeGit(HEAD, new Error('boom')).git })
    await failing.u.refresh()
    await failing.u.refresh()
    expect(failing.errors).toEqual(['检查新版本失败：boom'])
    expect(errors).toEqual([])
  })

  it('并发 refresh 共享同一次检查', async () => {
    const { git, calls } = fakeGit(HEAD)
    const { u } = updater({ git })
    await Promise.all([u.refresh(), u.refresh(), u.refresh()])
    expect(calls.filter((c) => c[0] === 'rev-parse')).toHaveLength(1)
  })

  it('定时检查：start 立即检查一次，之后按间隔重复', async () => {
    vi.useFakeTimers()
    try {
      const { git, calls } = fakeGit(HEAD)
      const { u } = updater({ git, intervalMs: 1000 })
      u.start()
      await vi.advanceTimersByTimeAsync(2500)
      u.stop()
      expect(calls.filter((c) => c[0] === 'rev-parse').length).toBeGreaterThanOrEqual(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('取消确认不执行任何操作', async () => {
    const rec: { cmd?: string } = {}
    const { u } = updater({ confirm: () => Promise.resolve(false), spawn: fakeSpawn(0, rec) })
    await u.refresh()
    expect(await u.install()).toEqual({ status: 'cancelled' })
    expect(rec.cmd).toBeUndefined()
  })

  it('确认后安装；没有新版本时拒绝；安装中拒绝重复触发', async () => {
    const { u } = updater()
    expect(await u.install()).toMatchObject({ status: 'failed', error: '当前没有可安装的新版本' })
    await u.refresh()
    const first = u.install()
    expect(await u.install()).toMatchObject({ status: 'failed', error: '安装正在进行中' })
    expect(await first).toMatchObject({ status: 'done' })
    expect(await u.install()).toMatchObject({ status: 'done' })
  })
})

describe('settings.selfProject', () => {
  async function load(json: string): Promise<ReturnType<typeof loadSettings>> {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'settings.json'), json)
    return loadSettings(dir)
  }

  it('可选；非空字符串合法，其他类型报错', async () => {
    expect((await load('{}')).selfProject).toBeUndefined()
    expect((await load('{"selfProject":"my-app"}')).selfProject).toBe('my-app')
    await expect(load('{"selfProject":""}')).rejects.toThrow('selfProject')
    await expect(load('{"selfProject":3}')).rejects.toThrow('selfProject')
  })
})
