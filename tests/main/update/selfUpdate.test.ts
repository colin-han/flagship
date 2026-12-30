import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../../../src/shared/ipc'
import type { ProjectConfig } from '../../../src/shared/types'
import {
  isReleaseVerified,
  checkForUpdate,
  installEnv,
  installLogName,
  isNetworkFailure,
  runInstall,
  SelfUpdater,
  WATCHDOG_TIMEOUT_SEC,
  type GitRunner,
  type SelfUpdaterDeps,
  type SpawnFn,
  type WatchdogArgs
} from '../../../src/main/update/selfUpdate'
import { readPending, readUpdateFailed, writePending, writeUpdateFailed } from '../../../src/main/update/launchState'
import { loadSettings } from '../../../src/main/appController'
import { waitFor } from '../../helpers/waitFor'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { describeUpdate } from '../../../src/renderer/updateLogic'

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
    expect(await checkForUpdate({ build: BUILD, repoPath: '/r', branch: 'develop', git })).toEqual({ behind: 3, branch: 'develop', head: HEAD })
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
  it('补全 PATH（volta / homebrew），要求脚本不退出当前 app 并先跑检查', () => {
    const env = installEnv({ PATH: '/usr/bin' }, '/Users/x')
    expect(env.PATH?.split(':')).toEqual(['/usr/bin', '/Users/x/.volta/bin', '/opt/homebrew/bin', '/usr/local/bin', '/bin'])
    expect(env.FLAGSHIP_INSTALL_SKIP_QUIT).toBe('1')
    expect(env.FLAGSHIP_INSTALL_RUN_CHECKS).toBe('1')
  })

  it('提交已由发布脚本验证时不设 FLAGSHIP_INSTALL_RUN_CHECKS（TK-228）', () => {
    expect(installEnv({ PATH: '/usr/bin' }, '/Users/x', true).FLAGSHIP_INSTALL_RUN_CHECKS).toBeUndefined()
    expect(installEnv({ PATH: '/usr/bin' }, '/Users/x', false).FLAGSHIP_INSTALL_RUN_CHECKS).toBe('1')
  })

  it('isReleaseVerified：有标记才算已验证；git 失败视为未验证', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fl-ver-'))
    try {
      const sha = 'a'.repeat(40)
      await mkdir(join(dir, '.git', 'flagship-verified'), { recursive: true })
      const git = async (): Promise<string> => '.git\n'
      expect(await isReleaseVerified(dir, sha, git)).toBe(false)
      await writeFile(join(dir, '.git', 'flagship-verified', sha), 'x')
      expect(await isReleaseVerified(dir, sha, git)).toBe(true)
      expect(await isReleaseVerified(dir, sha, async () => { throw new Error('x') })).toBe(false)
      expect(await isReleaseVerified(dir, '../evil', git)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('日志文件名带时间', () => {
    expect(installLogName(new Date(2026, 10, 13, 9, 5, 7))).toBe('install-20261113-090507.log')
  })
})

function fakeSpawn(code: number | null, record: { cmd?: string; args?: string[]; cwd?: string } = {}): SpawnFn {
  return (cmd, args, opts) => {
    Object.assign(record, { cmd, args, cwd: opts.cwd })
    const child = new EventEmitter()
    // 用微任务而不是定时器：部分用例使用 fake timers。
    queueMicrotask(() => child.emit('close', code))
    return child as never
  }
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-update-'))
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })) // 后台的异步写可能与清理竞争：ENOTEMPTY 时重试

describe('runInstall', () => {
  it('在仓库目录运行 install-local.sh <分支>，成功时返回日志路径', async () => {
    const rec: { cmd?: string; args?: string[]; cwd?: string } = {}
    const r = await runInstall({ repoPath: '/repo', branch: 'develop', logDir: join(dir, 'logs'), now: new Date(2026, 0, 2, 3, 4, 5), spawn: fakeSpawn(0, rec) })
    expect(rec).toEqual({ cmd: 'bash', args: ['scripts/install-local.sh', 'develop'], cwd: '/repo' })
    expect(r).toEqual({ status: 'done', logFile: join(dir, 'logs', 'install-20260102-030405.log') })
    expect(await readFile(join(dir, 'logs', 'install-20260102-030405.log'), 'utf8')).toBe('')
  })

  it('带 appBundlePath 时安装到它所在目录并同名替换（安装位置 = 重启位置）', async () => {
    let env: NodeJS.ProcessEnv | undefined
    const inner = fakeSpawn(0)
    const spawn: SpawnFn = (cmd, args, opts) => {
      env = opts.env
      return inner(cmd, args, opts)
    }
    await runInstall({ repoPath: '/repo', branch: 'develop', logDir: dir, spawn, appBundlePath: '/Users/x/Applications/Flagship.app' })
    expect(env?.INSTALL_DIR).toBe('/Users/x/Applications')
    expect(env?.INSTALL_APP_NAME).toBe('Flagship.app')
  })

  it('不带 appBundlePath 时不设置 INSTALL_DIR（沿用脚本默认）', async () => {
    let env: NodeJS.ProcessEnv | undefined
    const inner = fakeSpawn(0)
    const spawn: SpawnFn = (cmd, args, opts) => {
      env = opts.env
      return inner(cmd, args, opts)
    }
    await runInstall({ repoPath: '/repo', branch: 'develop', logDir: dir, spawn, env: {} })
    expect(env?.INSTALL_DIR).toBeUndefined()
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
  repoPath: dir,
  mainBranch: 'develop',
  goal: '',
  worktreeRoot: '/wt',
  sessions: [],
  ...extra
})

interface Harness {
  u: SelfUpdater
  states: UpdateState[]
  relaunch: ReturnType<typeof vi.fn>
  blocked: { value: boolean }
  watchdog: WatchdogArgs[]
  built: string[]
  failedBuilds: UpdateState[]
  errors: string[]
  head: { value: string }
  exitCodes: number[]
}

function harness(over: Partial<SelfUpdaterDeps> = {}, opts: { exitCodes?: number[] } = {}): Harness {
  const states: UpdateState[] = []
  const watchdog: WatchdogArgs[] = []
  const built: string[] = []
  const failedBuilds: UpdateState[] = []
  const errors: string[] = []
  const head = { value: HEAD }
  const exitCodes = opts.exitCodes ?? []
  const git: GitRunner = (_c, args) => Promise.resolve(args[0] === 'rev-parse' ? head.value : '2')
  const relaunch = vi.fn()
  // 默认认为输入框被占用：避免用例结束时还有异步的自动重启在写文件；关心重启的用例自己改成 false。
  const blocked = { value: true }
  const u = new SelfUpdater({
    enabled: true,
    autoUpdate: true,
    build: BUILD,
    branch: 'main',
    getProject: () => Promise.resolve(project()),
    // 测试替身：更新脚本就在项目的临时目录里（真实运行时是主工作目录，见 updateScriptDir 的用例）
    scriptDir: () => Promise.resolve(dir),
    dataDir: dir,
    logDir: join(dir, 'logs'),
    onChange: (st) => void states.push(st),
    onBuildFailed: (st) => void failedBuilds.push(st),
    confirm: () => Promise.resolve(true),
    canRestart: () => !blocked.value,
    relaunch,
    appBundlePath: '/Applications/Flagship.app',
    git,
    spawn: (cmd, args, o) => {
      built.push(`${args[1]}@${head.value}`)
      return fakeSpawn(exitCodes.length > 0 ? (exitCodes.shift() as number) : 0)(cmd, args, o)
    },
    spawnWatchdog: (a) => void watchdog.push(a),
    onError: (m) => void errors.push(m),
    ...over
  })
  return { u, states, relaunch, blocked, watchdog, built, failedBuilds, errors, head, exitCodes }
}

const phases = (h: Harness): string[] => h.states.map((x) => x.phase)

describe('SelfUpdater：自动更新', () => {
  beforeEach(async () => {
    await mkdir(join(dir, 'scripts'), { recursive: true })
    await writeFile(join(dir, 'scripts', 'update-watchdog.sh'), '#!/bin/bash\n')
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-02-01T12:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('发布分支前进：自动构建（不确认）→ 已安装；输入框都干净时立即自动重启', async () => {
    const h = harness()
    h.blocked.value = false
    await h.u.refresh()
    expect(h.built).toEqual([`main@${HEAD}`])
    expect(phases(h)).toEqual(['building', 'building', 'installed'])
    expect(h.states[1]).toMatchObject({ phase: 'building', head: HEAD, logFile: expect.stringContaining('install-') })
    expect(h.u.state).toEqual({ phase: 'installed', head: HEAD, logFile: expect.stringContaining('install-'), autoRestart: true })
    await waitFor(() => expect(h.relaunch).toHaveBeenCalledTimes(1))
    h.u.stop()
  })

  it('重启前写 update-pending、启动回滚守护', async () => {
    const h = harness()
    h.blocked.value = false
    await h.u.refresh()
    await waitFor(() => expect(h.relaunch).toHaveBeenCalledTimes(1))
    expect(h.watchdog).toEqual([
      {
        script: join(dir, 'scripts', 'update-watchdog.sh'),
        dataDir: dir,
        commit: HEAD,
        appPath: '/Applications/Flagship.app',
        prevPath: '/Applications/.Flagship.app.prev',
        timeoutSec: WATCHDOG_TIMEOUT_SEC
      }
    ])
    expect(await readPending(dir)).toMatchObject({ commit: HEAD })
  })

  it('有窗口的输入框未提交（或提交进行中）时不重启，全部干净后（recheck）才重启', async () => {
    const h = harness()
    await h.u.refresh()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000) // 没有倒计时：等多久都不会自己重启
    expect(h.u.state).toMatchObject({ phase: 'installed', autoRestart: true })
    expect(h.relaunch).not.toHaveBeenCalled()
    await h.u.recheck() // 仍被占用
    expect(h.relaunch).not.toHaveBeenCalled()
    h.blocked.value = false
    await h.u.recheck()
    expect(h.relaunch).toHaveBeenCalledTimes(1)
    await h.u.recheck() // 不会重复重启
    expect(h.relaunch).toHaveBeenCalledTimes(1)
  })

  it('立即重启（手动）：守护照常启动，只重启一次；没有待切换的新版本时只重启', async () => {
    const h = harness()
    h.blocked.value = true
    await h.u.refresh()
    await h.u.restartNow()
    expect(h.relaunch).toHaveBeenCalledTimes(1)
    expect(h.watchdog).toHaveLength(1)

    const idle = harness()
    await idle.u.restartNow()
    expect(idle.relaunch).toHaveBeenCalledTimes(1)
    expect(idle.watchdog).toEqual([])
  })

  it('取消自动重启（TK-444）：不再重启，状态变为已就绪待手动重启；手动重启仍走原流程（含回滚守护）；更新的提交重新提示', async () => {
    const h = harness()
    await h.u.refresh()
    expect(h.u.state).toMatchObject({ phase: 'installed', head: HEAD, autoRestart: true })
    expect(h.u.cancelAutoRestart()).toBe(true)
    expect(h.u.state).toEqual(expect.objectContaining({ phase: 'installed', head: HEAD }))
    expect(h.u.state).not.toHaveProperty('autoRestart')
    expect(h.errors.join()).toContain('用户取消了本次自动重启')
    // 输入框清空、等再久也不会自动重启
    h.blocked.value = false
    await h.u.recheck()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(h.relaunch).not.toHaveBeenCalled()
    // 再次检查：发布分支没有前进，保持待手动重启
    await h.u.refresh()
    expect(h.u.state).toMatchObject({ phase: 'installed', head: HEAD })
    expect(h.u.state).not.toHaveProperty('autoRestart')
    expect(h.built).toHaveLength(1)
    // 没有待自动重启的更新时取消是空操作
    expect(h.u.cancelAutoRestart()).toBe(false)
    // 手动立即重启：写 update-pending、启动回滚守护
    await h.u.restartNow()
    expect(h.relaunch).toHaveBeenCalledTimes(1)
    expect(h.watchdog).toHaveLength(1)
    expect(await readPending(dir)).toMatchObject({ commit: HEAD })
  })

  it('取消后发布分支前进到更新的提交：重新构建并按正常流程提示（autoRestart）', async () => {
    const h = harness()
    await h.u.refresh()
    h.u.cancelAutoRestart()
    h.head.value = 'f'.repeat(40)
    await h.u.refresh()
    expect(h.built).toHaveLength(2)
    expect(h.u.state).toMatchObject({ phase: 'installed', head: 'f'.repeat(40), autoRestart: true })
    expect(h.relaunch).not.toHaveBeenCalled() // 默认输入框被占用：只提示不重启
  })

  it('缺少守护脚本时仍重启，并报告没有回滚保护', async () => {
    await rm(join(dir, 'scripts'), { recursive: true, force: true })
    const h = harness()
    h.blocked.value = true
    await h.u.refresh()
    await h.u.restartNow()
    expect(h.relaunch).toHaveBeenCalledTimes(1)
    expect(h.watchdog).toEqual([])
    expect(h.errors.join()).toContain('没有自动回滚保护')
  })

  it('构建失败：状态 failed、通知一次；同一提交不再重试，发布分支再前进后重试', async () => {
    const h = harness({}, { exitCodes: [2, 0] })
    h.blocked.value = true // 第二次构建成功后不要真的重启（本用例不关心重启）
    await h.u.refresh()
    expect(h.u.state).toMatchObject({ phase: 'failed', head: HEAD, error: '安装脚本退出码 2' })
    expect(h.failedBuilds).toHaveLength(1)
    await h.u.refresh()
    await h.u.refresh()
    expect(h.built).toHaveLength(1)
    // 再前进一个提交：重试，成功
    h.head.value = 'c'.repeat(40)
    await h.u.refresh()
    expect(h.built).toHaveLength(2)
    expect(h.u.state).toMatchObject({ phase: 'installed', head: 'c'.repeat(40) })
  })

  it('构建失败后用户可手动重试（弹窗确认），成功后不自动重启', async () => {
    const h = harness({}, { exitCodes: [2, 0] })
    await h.u.refresh()
    expect(await h.u.install()).toMatchObject({ status: 'done' })
    expect(h.u.state).toMatchObject({ phase: 'installed' })
    expect((h.u.state as { autoRestart?: boolean }).autoRestart).toBeUndefined()
    await h.u.recheck()
    expect(h.relaunch).not.toHaveBeenCalled()
  })

  it('构建 / 等待重启期间不会被新的检查打断', async () => {
    const h = harness()
    h.blocked.value = true
    await h.u.refresh()
    h.head.value = 'd'.repeat(40)
    await h.u.refresh()
    expect(h.built).toHaveLength(1)
    expect(h.u.state).toMatchObject({ phase: 'installed', head: HEAD })
  })

  it('追平 / 没有新提交时保持 idle，不构建', async () => {
    const h = harness()
    h.head.value = BUILD
    await h.u.refresh()
    expect(h.built).toEqual([])
    expect(h.u.state).toEqual({ phase: 'idle' })
  })

  it('dev 模式（enabled=false）不检查、不构建', async () => {
    const h = harness({ enabled: false })
    await h.u.start()
    await h.u.refresh()
    h.u.stop()
    expect(h.built).toEqual([])
    expect(h.states).toEqual([])
  })

  it('定时检查：start 后按间隔重复检查', async () => {
    const calls: string[][] = []
    const h = harness({ intervalMs: 1000, git: (_c, a) => (calls.push(a), Promise.resolve(a[0] === 'rev-parse' ? BUILD : '0')) })
    await h.u.start()
    await vi.advanceTimersByTimeAsync(2500)
    h.u.stop()
    expect(calls.filter((c) => c[0] === 'rev-parse').length).toBeGreaterThanOrEqual(3)
  })

  it('找不到自身项目：无状态；git 出错保留上次状态且同一错误只报告一次', async () => {
    const none = harness({ getProject: () => Promise.resolve(undefined) })
    await none.u.refresh()
    expect(none.u.state).toEqual({ phase: 'idle' })
    const bad = harness({ git: () => Promise.reject(new Error('boom')) })
    await bad.u.refresh()
    await bad.u.refresh()
    expect(bad.errors).toEqual(['检查新版本失败：boom'])
  })

  it('并发 refresh 共享同一次检查', async () => {
    const h = harness()
    await Promise.all([h.u.refresh(), h.u.refresh(), h.u.refresh()])
    expect(h.built).toHaveLength(1)
  })
})

describe('SelfUpdater：autoUpdate=false（只提示）', () => {
  it('发布分支前进时只提示 available，不构建', async () => {
    const h = harness({ autoUpdate: false })
    await h.u.refresh()
    expect(h.built).toEqual([])
    expect(h.u.state).toEqual({ phase: 'available', behind: 2, branch: 'main', head: HEAD })
  })

  it('取消确认不执行任何操作；确认后安装，等用户自己重启', async () => {
    const cancel = harness({ autoUpdate: false, confirm: () => Promise.resolve(false) })
    await cancel.u.refresh()
    expect(await cancel.u.install()).toEqual({ status: 'cancelled' })
    expect(cancel.built).toEqual([])
    expect(cancel.u.state.phase).toBe('available')

    const ok = harness({ autoUpdate: false })
    await ok.u.refresh()
    expect(await ok.u.install()).toMatchObject({ status: 'done' })
    expect(ok.u.state).toMatchObject({ phase: 'installed', head: HEAD })
    expect((ok.u.state as { autoRestart?: boolean }).autoRestart).toBeUndefined()
    expect(ok.relaunch).not.toHaveBeenCalled()
  })

  it('没有新版本时拒绝；安装中拒绝重复触发', async () => {
    const h = harness({ autoUpdate: false })
    expect(await h.u.install()).toMatchObject({ status: 'failed', error: '当前没有可安装的新版本' })
    await h.u.refresh()
    const first = h.u.install()
    expect(await h.u.install()).toMatchObject({ status: 'failed', error: '安装正在进行中' })
    expect(await first).toMatchObject({ status: 'done' })
  })
})

describe('SelfUpdater：回滚与启动检查', () => {
  it('上次启动失败被回滚：提示 rolledBack，该提交不再自动安装；确认后保持不安装', async () => {
    await writeUpdateFailed(dir, { commit: HEAD, reason: '启动后 90 秒内未能完成初始化' })
    const h = harness()
    await h.u.start()
    h.u.stop()
    expect(h.u.state).toEqual({ phase: 'rolledBack', commit: HEAD, reason: '启动后 90 秒内未能完成初始化' })
    expect(h.built).toEqual([])
    await h.u.dismissNotice()
    expect(h.u.state).toEqual({ phase: 'idle' })
    expect(await readUpdateFailed(dir)).toMatchObject({ commit: HEAD, acknowledged: true })

    // 重新启动：已确认的失败提交仍不安装，也不再提示
    const again = harness()
    await again.u.start()
    again.u.stop()
    again.blocked.value = true
    await again.u.refresh() // 等 start 触发的那次检查结束
    expect(again.u.state).toEqual({ phase: 'idle' })
    expect(again.built).toEqual([])

    // 发布分支前进到新提交：清除失败记录并重试
    again.head.value = 'e'.repeat(40)
    await again.u.refresh()
    expect(again.built).toHaveLength(1)
    expect(await readUpdateFailed(dir)).toBeUndefined()
  })

  it('启动时清理 update-pending；失败提交就是当前构建（后来修好了）时清理 update-failed', async () => {
    await writePending(dir, { commit: BUILD, at: 'x' })
    await writeUpdateFailed(dir, { commit: BUILD, reason: 'old' })
    const h = harness({ git: () => Promise.resolve(BUILD) })
    await h.u.init()
    expect(await readPending(dir)).toBeUndefined()
    expect(await readUpdateFailed(dir)).toBeUndefined()
    expect(h.u.state).toEqual({ phase: 'idle' })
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

describe('settings.autoUpdate / releaseBranch', () => {
  async function load(json: string): Promise<ReturnType<typeof loadSettings>> {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'settings.json'), json)
    return loadSettings(dir)
  }

  it('可选；类型不对报错', async () => {
    const d = await load('{}')
    expect([d.autoUpdate, d.releaseBranch]).toEqual([undefined, undefined])
    const s = await load('{"autoUpdate":false,"releaseBranch":"release"}')
    expect([s.autoUpdate, s.releaseBranch]).toEqual([false, 'release'])
    await expect(load('{"autoUpdate":"yes"}')).rejects.toThrow('autoUpdate')
    await expect(load('{"releaseBranch":""}')).rejects.toThrow('releaseBranch')
    await expect(load('{"releaseBranch":1}')).rejects.toThrow('releaseBranch')
  })
})

describe('监听发布分支 ref (TK-81)', () => {
  it('start 后监听 .git 与 refs/heads，变化去抖 1 秒触发检查；stop 关闭监听；默认兜底间隔 5 分钟', async () => {
    const { mkdir: mk, mkdtemp: mt, rm: rmr } = await import('node:fs/promises')
    const { DEFAULT_CHECK_INTERVAL_MS } = await import('../../../src/main/update/selfUpdate')
    expect(DEFAULT_CHECK_INTERVAL_MS).toBe(5 * 60 * 1000)
    const repo = await mt(join(tmpdir(), 'fl-watch-'))
    await mk(join(repo, '.git', 'refs', 'heads'), { recursive: true })
    const watched: string[] = []
    const closed: string[] = []
    let fire: (() => void) | undefined
    const calls: string[][] = []
    const git: GitRunner = (_c, args) => {
      calls.push(args)
      return Promise.resolve(args[0] === 'rev-parse' ? `${BUILD}\n` : '0\n')
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const u = new SelfUpdater({
        enabled: true,
        autoUpdate: false,
        build: BUILD,
        branch: 'main',
        getProject: () => Promise.resolve({ repoPath: repo } as ProjectConfig),
        dataDir: repo,
        logDir: join(repo, 'logs'),
        onChange: () => undefined,
        confirm: () => Promise.resolve(true),
        canRestart: () => false,
        relaunch: () => undefined,
        git,
        intervalMs: 3_600_000,
        watch: (dir, cb) => {
          watched.push(dir)
          fire = cb
          return () => void closed.push(dir)
        }
      })
      await u.start()
      expect(watched).toEqual([join(repo, '.git'), join(repo, '.git', 'refs', 'heads')])
      const before = calls.length
      fire?.()
      fire?.()
      await vi.advanceTimersByTimeAsync(999)
      expect(calls.length).toBe(before)
      await vi.advanceTimersByTimeAsync(2)
      expect(calls.length).toBe(before + 1) // 连续变化只检查一次
      u.stop()
      expect(closed).toHaveLength(2)
    } finally {
      vi.useRealTimers()
      await rmr(repo, { recursive: true, force: true })
    }
  })
})

describe('SelfUpdater：一律完整安装（D-151）', () => {
  it('只改界面的版本也走完整安装，不看改了哪些文件；装好后重启 app', async () => {
    const gitCalls: string[][] = []
    const h = harness({
      git: (_c, args) => {
        gitCalls.push(args)
        if (args[0] === 'diff') return Promise.resolve('src/renderer/App.tsx')
        return Promise.resolve(args[0] === 'rev-parse' ? HEAD : '2')
      }
    })
    h.blocked.value = false
    await h.u.refresh()
    expect(h.built).toHaveLength(1)
    expect(h.states).toContainEqual({ phase: 'installed', head: HEAD, logFile: expect.stringContaining('install-'), autoRestart: true })
    expect(gitCalls.some((a) => a[0] === 'diff')).toBe(false)
    await waitFor(() => expect(h.relaunch).toHaveBeenCalledTimes(1))
  })

  it('启动时删除旧版留下的 renderer-overlay/，不动数据目录里的其他内容', async () => {
    await mkdir(join(dir, 'renderer-overlay', HEAD), { recursive: true })
    await writeFile(join(dir, 'renderer-overlay', HEAD, 'index.html'), 'x')
    await writeFile(join(dir, 'settings.json'), '{}')
    await harness().u.init()
    expect(existsSync(join(dir, 'renderer-overlay'))).toBe(false)
    expect(existsSync(join(dir, 'settings.json'))).toBe(true)
  })

  it('renderer-overlay 是符号链接时不跟随、不删除，只记日志', async () => {
    await mkdir(join(dir, 'elsewhere'))
    await writeFile(join(dir, 'elsewhere', 'keep.txt'), 'x')
    await symlink(join(dir, 'elsewhere'), join(dir, 'renderer-overlay'))
    const h = harness()
    await h.u.init()
    expect((await lstat(join(dir, 'renderer-overlay'))).isSymbolicLink()).toBe(true)
    expect(existsSync(join(dir, 'elsewhere', 'keep.txt'))).toBe(true)
    expect(h.errors.join()).toContain('renderer-overlay')
  })
})

describe('isNetworkFailure（TK-463）', () => {
  it.each([
    'getaddrinfo ENOTFOUND github.com',
    'Error: read ECONNRESET',
    'connect ETIMEDOUT 140.82.112.3:443',
    'fatal: unable to access \'https://example.com/r.git/\': Could not resolve host: example.com',
    'ssh: connect to host example.com port 22: Operation timed out',
    'fatal: Could not read from remote repository.',
    'Client network socket disconnected before secure TLS connection was established'
  ])('网络类：%s', (text) => {
    expect(isNetworkFailure(text)).toBe(true)
  })

  it.each(['安装脚本退出码 2', 'error TS2345: Argument of type', '  ✗ tests/foo.test.ts > bar  AssertionError: expected 1 to be 2', 'ELIFECYCLE Command failed with exit code 1'])('非网络类：%s', (text) => {
    expect(isNetworkFailure(text)).toBe(false)
  })
})

describe('SelfUpdater：网络失败自动重试（TK-463）', () => {
  /** 手动推进的时钟：schedule / now 注入，不依赖真实耗时 */
  function retryHarness(exitCodes: number[], logTail: { value: string }): { h: Harness; clock: ManualClock; scheduled: number[] } {
    const clock = manualClock(Date.parse('2026-02-01T12:00:00Z'))
    const scheduled: number[] = []
    const h = harness(
      {
        now: clock.now,
        schedule: (fn, ms) => {
          scheduled.push(ms)
          const t = clock.setTimer(fn, ms)
          return () => clock.clearTimer(t)
        },
        readLogTail: () => Promise.resolve(logTail.value)
      },
      { exitCodes }
    )
    return { h, clock, scheduled }
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }

  beforeEach(async () => {
    await mkdir(join(dir, 'scripts'), { recursive: true })
    await writeFile(join(dir, 'scripts', 'update-watchdog.sh'), '#!/bin/bash\n')
  })

  it('网络失败不标 failedCommit：进入 retrying，横幅写明「N 分钟后自动重试（第 k/3 次）」；不发失败通知', async () => {
    const tail = { value: '⨯ getaddrinfo ENOTFOUND github.com  failedTask=build' }
    const { h, scheduled } = retryHarness([1], tail)
    await h.u.refresh()
    expect(h.u.state).toMatchObject({ phase: 'retrying', head: HEAD, attempt: 1, max: 3, delayMin: 1 })
    expect(scheduled).toEqual([60_000])
    expect(h.failedBuilds).toHaveLength(0)
    expect(h.errors.some((m) => m.includes('1 分钟后自动重试（第 1/3 次）'))).toBe(true)
    const info = describeUpdate(h.u.state, false)
    expect(info?.text).toContain('网络失败，1 分钟后自动重试（第 1/3 次）')
    expect(info?.actions).toEqual(['retryNow'])
    expect(await readUpdateFailed(dir)).toBeUndefined()
    h.u.stop()
  })

  it('退避期间定时检查不提前重试；到点自动重试，按 1 / 5 / 15 分钟退避，成功即回到正常流程', async () => {
    const tail = { value: 'connect ETIMEDOUT 140.82.112.3:443' }
    const { h, clock, scheduled } = retryHarness([1, 1, 1, 0], tail)
    await h.u.refresh()
    await h.u.refresh() // 退避中：不重试
    expect(h.built).toHaveLength(1)
    clock.advance(60_000)
    await flush()
    await h.u.refresh()
    expect(h.built).toHaveLength(2)
    expect(h.u.state).toMatchObject({ phase: 'retrying', attempt: 2, delayMin: 5 })
    clock.advance(5 * 60_000)
    await flush()
    await h.u.refresh()
    expect(h.built).toHaveLength(3)
    expect(h.u.state).toMatchObject({ phase: 'retrying', attempt: 3, delayMin: 15 })
    clock.advance(15 * 60_000)
    await flush()
    await h.u.refresh()
    expect(h.built).toHaveLength(4)
    expect(h.u.state).toMatchObject({ phase: 'installed', head: HEAD })
    expect(scheduled).toEqual([60_000, 5 * 60_000, 15 * 60_000])
    h.u.stop()
  })

  it('次数有上限：3 次重试都失败后进入 failed（标记不再重试，通知一次，错误里写明已重试 3 次）', async () => {
    const tail = { value: 'getaddrinfo ENOTFOUND github.com' }
    const { h, clock } = retryHarness([1, 1, 1, 1], tail)
    await h.u.refresh()
    for (const min of [1, 5, 15]) {
      clock.advance(min * 60_000)
      await flush()
      await h.u.refresh()
    }
    expect(h.built).toHaveLength(4)
    expect(h.u.state).toMatchObject({ phase: 'failed', head: HEAD })
    expect((h.u.state as { error: string }).error).toContain('网络失败，已自动重试 3 次')
    expect(h.failedBuilds).toHaveLength(1)
    await h.u.refresh()
    expect(h.built).toHaveLength(4) // 同一提交不再重试
    h.u.stop()
  })

  it('非网络失败：照旧标 failedCommit、不重试', async () => {
    const tail = { value: 'error TS2345: Argument of type' }
    const { h, clock, scheduled } = retryHarness([2, 0], tail)
    await h.u.refresh()
    expect(h.u.state).toMatchObject({ phase: 'failed', head: HEAD, error: '安装脚本退出码 2' })
    expect(scheduled).toEqual([])
    expect(h.failedBuilds).toHaveLength(1)
    clock.advance(60 * 60_000)
    await flush()
    await h.u.refresh()
    expect(h.built).toHaveLength(1)
    h.u.stop()
  })

  it('退避期间发布分支前进到新提交：放弃旧提交的重试，立即构建新提交且重试计数重新开始', async () => {
    const tail = { value: 'getaddrinfo ENOTFOUND github.com' }
    const { h, scheduled } = retryHarness([1, 0], tail)
    await h.u.refresh()
    expect(h.u.state).toMatchObject({ phase: 'retrying', head: HEAD })
    h.head.value = 'c'.repeat(40)
    await h.u.refresh()
    expect(h.built).toEqual([`main@${HEAD}`, `main@${'c'.repeat(40)}`])
    expect(h.u.state).toMatchObject({ phase: 'installed', head: 'c'.repeat(40) })
    expect(scheduled).toEqual([60_000])
    h.u.stop()
  })

  it('用户点「立即重试」：不等退避、不弹确认，成功后正常安装', async () => {
    const tail = { value: 'read ECONNRESET' }
    const { h } = retryHarness([1, 0], tail)
    await h.u.refresh()
    expect(h.u.state.phase).toBe('retrying')
    expect(await h.u.install()).toMatchObject({ status: 'done' })
    expect(h.built).toHaveLength(2)
    expect(h.u.state).toMatchObject({ phase: 'installed', head: HEAD })
    h.u.stop()
  })

  it('追平（发布分支回到当前构建）时清掉重试状态；stop 取消定时器', async () => {
    const tail = { value: 'getaddrinfo ENOTFOUND github.com' }
    const { h, clock } = retryHarness([1], tail)
    await h.u.refresh()
    expect(clock.pending()).toBe(1)
    h.head.value = BUILD
    await h.u.refresh()
    expect(h.u.state).toEqual({ phase: 'idle' })
    expect(clock.pending()).toBe(0)
    h.u.stop()
  })
})
