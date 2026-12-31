import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SETUP_TIMEOUT_SEC,
  runSetupCommand,
  setupEnv,
  setupEventText,
  WorktreeSetupService,
  type SetupChild,
  type SetupResult,
  type SetupSpawn,
  type WorktreeSetupServiceOptions
} from '../../../src/main/git/worktreeSetup'
import { resolveAppPaths } from '../../../src/main/paths'
import type { ProjectConfig } from '../../../src/shared/types'

let tmp: string
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'wtsetup-'))
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(tmp, { recursive: true, force: true })
})

/** 假子进程：由测试决定何时 close / error。 */
function fakeChild(pid = 4242): { child: SetupChild; spawned: Promise<void>; markSpawned(): void; close(code: number | null): void; fail(e: Error): void } {
  let markSpawned: () => void = () => undefined
  const spawned = new Promise<void>((r) => (markSpawned = r))
  let onClose: (c: number | null) => void = () => undefined
  let onError: (e: Error) => void = () => undefined
  const child: SetupChild = {
    pid,
    once(event: 'error' | 'close', cb: never) {
      if (event === 'close') onClose = cb
      else onError = cb
    }
  } as SetupChild
  return { child, spawned, markSpawned, close: (c) => onClose(c), fail: (e) => onError(e) }
}

describe('setupEnv', () => {
  it('补全 PATH，加 CI / BOOTSTRAP_NO_LIVE 与 FLAGSHIP_* 上下文', () => {
    const env = setupEnv({ PATH: '/usr/bin', HOME: '/h' }, '/home/u', { project: 'p', role: 'worker-2', worktree: '/wt/worker-2', mainBranch: 'develop', repo: '/repo' })
    expect(env).toMatchObject({
      CI: '1',
      BOOTSTRAP_NO_LIVE: '1',
      FLAGSHIP_PROJECT: 'p',
      FLAGSHIP_ROLE: 'worker-2',
      FLAGSHIP_WORKTREE: '/wt/worker-2',
      FLAGSHIP_MAIN_BRANCH: 'develop',
      FLAGSHIP_REPO: '/repo',
      HOME: '/h'
    })
    expect(env.PATH).toContain('/home/u/.volta/bin')
    expect(env.PATH).toContain('/opt/homebrew/bin')
  })
})

describe('runSetupCommand', () => {
  const base = (spawn: SetupSpawn, extra: object = {}): Parameters<typeof runSetupCommand>[0] => ({
    command: './scripts/bootstrap.sh',
    timeoutSec: 60,
    cwd: tmp,
    env: {},
    logFile: join(tmp, 'logs', 'x.log'),
    spawn,
    ...extra
  })

  it('用 bash -lc 在 cwd 执行；退出码 0 为成功，日志文件已创建', async () => {
    const f = fakeChild()
    const calls: Array<{ cmd: string; args: string[]; cwd: string }> = []
    const p = runSetupCommand(
      base((cmd, args, o) => {
        calls.push({ cmd, args, cwd: o.cwd })
        f.markSpawned()
        return f.child
      })
    )
    await f.spawned
    f.close(0)
    expect(await p).toEqual({ ok: true, logFile: join(tmp, 'logs', 'x.log') })
    expect(calls[0]).toEqual({ cmd: 'bash', args: ['-lc', './scripts/bootstrap.sh'], cwd: tmp })
    await expect(readFile(join(tmp, 'logs', 'x.log'), 'utf8')).resolves.toBe('')
  })

  it('shellArgs 可覆盖 bash 参数（测试用非登录 shell）', async () => {
    const f = fakeChild()
    const calls: string[][] = []
    const p = runSetupCommand(
      base(
        (_cmd, args) => {
          calls.push(args)
          f.markSpawned()
          return f.child
        },
        { shellArgs: ['-c'] }
      )
    )
    await f.spawned
    f.close(0)
    await p
    expect(calls[0]).toEqual(['-c', './scripts/bootstrap.sh'])
  })

  it('非 0 退出码为失败，带退出码', async () => {
    const f = fakeChild()
    const p = runSetupCommand(base(() => (f.markSpawned(), f.child)))
    await f.spawned
    f.close(3)
    expect(await p).toMatchObject({ ok: false, timedOut: false, error: '退出码 3' })
  })

  it('超时：kill 整个进程组并按超时失败返回', async () => {
    vi.useFakeTimers()
    const f = fakeChild(777)
    const killed: Array<[number, string]> = []
    const p = runSetupCommand(base(() => (f.markSpawned(), f.child), { timeoutSec: 5, kill: (pid: number, sig: string) => killed.push([pid, sig]) }))
    await f.spawned
    await vi.advanceTimersByTimeAsync(5000)
    expect(killed).toEqual([[777, 'SIGKILL']])
    f.close(null)
    expect(await p).toMatchObject({ ok: false, timedOut: true })
    expect((await p) as Extract<SetupResult, { ok: false }>).toHaveProperty('error', expect.stringContaining('5 秒'))
  })

  it('启动失败（spawn error）以失败结果返回，不抛出', async () => {
    const f = fakeChild()
    const p = runSetupCommand(base(() => (f.markSpawned(), f.child)))
    await f.spawned
    f.fail(new Error('spawn bash ENOENT'))
    expect(await p).toMatchObject({ ok: false, error: 'spawn bash ENOENT' })
  })
})

describe('WorktreeSetupService', () => {
  const paths = (): ReturnType<typeof resolveAppPaths> => resolveAppPaths({ appDataDir: tmp, isPackaged: true })
  const cfg = (setup?: ProjectConfig['worktreeSetup']): ProjectConfig => ({
    slug: 'proj',
    name: 'P',
    repoPath: '/repo',
    mainBranch: 'main',
    goal: '',
    worktreeRoot: '/wt',
    sessions: [],
    ...(setup ? { worktreeSetup: setup } : {})
  })
  const resolved = { dir: '/wt/worker-2', branch: 'proj/worker-2', createFrom: 'main' }

  it('仅在新建 worktree 时执行钩子；复用的不重跑', async () => {
    const run = vi.fn(async (): Promise<SetupResult> => ({ ok: true, logFile: 'l' }))
    const svc = new WorktreeSetupService({ paths: paths(), run, env: {}, home: '/h' })
    const created = await svc.ensure({ ensureWorktree: async () => 'created' }, cfg({ command: './b.sh' }), { role: 'worker-2', cwd: 'worktree' }, resolved)
    expect(created).toEqual({ created: true, setup: { ok: true, logFile: 'l' } })
    const reused = await svc.ensure({ ensureWorktree: async () => 'reused' }, cfg({ command: './b.sh' }), { role: 'worker-2', cwd: 'worktree' }, resolved)
    expect(reused).toEqual({ created: false })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('agent worktree 不要求检出指定分支（可已切到任务分支），主工作目录仍严格校验 (C1)', async () => {
    const svc = new WorktreeSetupService({ paths: paths(), run: async () => ({ ok: true, logFile: 'l' }), env: {}, home: '/h' })
    const calls: Array<{ requireBranch?: boolean }> = []
    const git = {
      ensureWorktree: async (_r: string, _d: string, o: { requireBranch?: boolean }): Promise<'reused'> => {
        calls.push(o)
        return 'reused'
      }
    }
    await svc.ensure(git, cfg(), { role: 'worker-2', cwd: 'worktree' }, resolved)
    await svc.ensure(git, cfg(), { role: 'reviewer', cwd: 'integration' }, { dir: '/wt/integration', branch: 'main' })
    expect(calls.map((c) => c.requireBranch)).toEqual([false, true])
  })

  it('执行期间登记进程，结束后清掉；重启清理不碰正在跑的', async () => {
    const dir = join(paths().projectDir('proj'), 'setup-procs')
    const during: number[] = []
    const run: WorktreeSetupServiceOptions['run'] = async (o) => {
      o.onSpawn?.(999_999_999, 't')
      during.push((await readdir(dir)).length)
      await svc.recover('proj')
      during.push((await readdir(dir)).length)
      return { ok: true, logFile: 'l' }
    }
    const svc = new WorktreeSetupService({ paths: paths(), run, env: {}, home: '/h' })
    await svc.run(cfg({ command: './b.sh' }), { role: 'worker-2' }, '/wt/worker-2')
    expect([during, await readdir(dir)]).toEqual([[1, 1], []])
  })

  it('命令、超时、cwd、环境与日志路径正确；未配置时不执行', async () => {
    const run = vi.fn(async (): Promise<SetupResult> => ({ ok: true, logFile: 'l' }))
    const svc = new WorktreeSetupService({ paths: paths(), run, env: {}, home: '/h', now: () => new Date(2026, 0, 2, 3, 4, 5) })
    await svc.run(cfg({ command: './b.sh' }), { role: 'worker-2' }, '/wt/worker-2')
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        command: './b.sh',
        timeoutSec: DEFAULT_SETUP_TIMEOUT_SEC,
        cwd: '/wt/worker-2',
        logFile: join(paths().projectDir('proj'), 'logs', 'worktree-setup-worker-2-20260102-030405.log'),
        env: expect.objectContaining({ FLAGSHIP_ROLE: 'worker-2', FLAGSHIP_WORKTREE: '/wt/worker-2', CI: '1' })
      })
    )
    await svc.run(cfg({ command: './b.sh', timeoutSec: 30 }), { role: 'worker-2' }, '/wt/worker-2')
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutSec: 30 }))
    run.mockClear()
    expect(await svc.run(cfg(), { role: 'worker-2' }, '/wt/worker-2')).toBeUndefined()
    expect(run).not.toHaveBeenCalled()
  })

  it('钩子失败不抛出：ensure 仍返回 created 与失败结果', async () => {
    const run = async (): Promise<SetupResult> => ({ ok: false, logFile: 'l', error: '退出码 1', timedOut: false })
    const svc = new WorktreeSetupService({ paths: paths(), run, env: {}, home: '/h' })
    const r = await svc.ensure({ ensureWorktree: async () => 'created' }, cfg({ command: './b.sh' }), { role: 'worker-2', cwd: 'worktree' }, resolved)
    expect(r.created).toBe(true)
    expect(r.setup).toMatchObject({ ok: false, error: '退出码 1' })
  })

  it('同一会话的初始化正在运行时拒绝并发重跑', async () => {
    let release: (r: SetupResult) => void = () => undefined
    let calls = 0
    const run = (): Promise<SetupResult> => (++calls === 1 ? new Promise((res) => (release = res)) : Promise.resolve({ ok: true, logFile: 'l' }))
    const svc = new WorktreeSetupService({ paths: paths(), run, env: {}, home: '/h' })
    const first = svc.run(cfg({ command: './b.sh' }), { role: 'worker-2' }, '/wt/worker-2')
    await expect(svc.run(cfg({ command: './b.sh' }), { role: 'worker-2' }, '/wt/worker-2')).rejects.toThrow('正在运行')
    release({ ok: true, logFile: 'l' })
    await first
    await expect(svc.run(cfg({ command: './b.sh' }), { role: 'worker-2' }, '/wt/worker-2')).resolves.toBeDefined()
  })
})

describe('setupEventText', () => {
  it('成功与失败文案', () => {
    expect(setupEventText('worker-2', { ok: true, logFile: '/l' })).toBe('worktree 初始化完成（worker-2），日志：/l')
    expect(setupEventText('worker-2', { ok: false, logFile: '/l', error: '退出码 1', timedOut: false })).toContain('worktree 初始化失败（worker-2）：退出码 1')
  })
})
