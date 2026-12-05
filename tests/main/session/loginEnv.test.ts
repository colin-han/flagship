import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LANG,
  EXIT_GRACE_MS,
  buildSessionEnv,
  ensureLoopbackNoProxy,
  createShellRunner,
  defaultShellRunner,
  mergeLoginEnv,
  parseEnvNul,
  pickSessionEnv,
  resolveLoginEnv,
  type ShellRunner
} from '../../../src/main/session/loginEnv'

const MARK = '__FLAGSHIP_ENV_BEGIN__'
const nul = (...items: string[]): string => items.join('\0') + '\0'

describe('parseEnvNul', () => {
  it('ignores rc noise before the marker and keeps values containing = and newlines', () => {
    const out = `Welcome!\nlast login...\n${MARK}${nul('PATH=/a:/b', 'X=1=2', 'MULTI=l1\nl2', 'EMPTY=', 'junk')}`
    expect(parseEnvNul(out)).toEqual({ PATH: '/a:/b', X: '1=2', MULTI: 'l1\nl2', EMPTY: '' })
  })
  it('throws when the marker is missing', () => {
    expect(() => parseEnvNul(nul('PATH=/a'))).toThrow(/标记/)
  })
})

describe('pickSessionEnv / mergeLoginEnv / buildSessionEnv', () => {
  const login = {
    PATH: '/Users/u/.volta/bin:/usr/bin',
    LANG: 'zh_CN.UTF-8',
    HTTPS_PROXY: 'http://p:1',
    no_proxy: 'localhost',
    ANTHROPIC_API_KEY: 'secret',
    EMPTY_PROXY: ''
  }
  it('picks only PATH, LANG and proxy vars', () => {
    expect(pickSessionEnv(login)).toEqual({
      PATH: '/Users/u/.volta/bin:/usr/bin',
      LANG: 'zh_CN.UTF-8',
      HTTPS_PROXY: 'http://p:1',
      no_proxy: 'localhost'
    })
  })
  it('login PATH/LANG/proxy override the GUI process env; other process vars are kept', () => {
    const merged = mergeLoginEnv({ PATH: '/usr/bin:/bin', HOME: '/Users/u' }, login)
    expect(merged.PATH).toBe(login.PATH)
    expect(merged.LANG).toBe('zh_CN.UTF-8')
    expect(merged.HTTPS_PROXY).toBe('http://p:1')
    expect(merged.HOME).toBe('/Users/u')
    expect(merged.ANTHROPIC_API_KEY).toBeUndefined()
  })
  it('falls back to process env and defaults LANG when login env is unavailable', () => {
    const merged = mergeLoginEnv({ PATH: '/usr/bin:/bin' }, undefined)
    expect(merged.PATH).toBe('/usr/bin:/bin')
    expect(merged.LANG).toBe(DEFAULT_LANG)
  })
  it('session env = whitelisted base vars overridden by settings.sessionEnv', () => {
    const base = mergeLoginEnv({ HOME: '/h' }, login)
    expect(buildSessionEnv(base, { LANG: 'en_US.UTF-8', FOO: 'bar' }).env).toEqual({
      PATH: login.PATH,
      LANG: 'en_US.UTF-8',
      HTTPS_PROXY: 'http://p:1',
      no_proxy: 'localhost',
      FOO: 'bar'
    })
  })
})

describe('buildSessionEnv proxy credentials', () => {
  it('skips proxy vars with userinfo (user:pass@) and warns once without values', () => {
    const r = buildSessionEnv(
      {
        PATH: '/p',
        HTTPS_PROXY: 'http://alice:s3cret@proxy:8080',
        http_proxy: 'bob:pw@proxy:3128',
        ALL_PROXY: 'socks5://proxy:1080',
        NO_PROXY: 'localhost,127.0.0.1'
      },
      { HTTP_PROXY: 'http://u:p@x:1/path@x' }
    )
    expect(r.env).toEqual({ PATH: '/p', ALL_PROXY: 'socks5://proxy:1080', NO_PROXY: 'localhost,127.0.0.1' })
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toMatch(/HTTPS_PROXY/)
    expect(r.warnings[0]).toMatch(/http_proxy/)
    expect(r.warnings[0]).toMatch(/HTTP_PROXY/)
    expect(r.warnings[0]).not.toMatch(/s3cret|alice|pw|proxy:/)
  })
  it('no warning when nothing is skipped; an @ only in the path is fine', () => {
    const r = buildSessionEnv({ PATH: '/p', HTTPS_PROXY: 'http://proxy:8080/a@b' })
    expect(r.env.HTTPS_PROXY).toBe('http://proxy:8080/a@b')
    expect(r.warnings).toEqual([])
  })
})

/**
 * 本文件真实进程用例的上限（vitest 用例超时与等待子进程就绪的轮询上限）。它只用来兜住真正的卡死，不参与任何计时断言：
 * 满载时（实测 load average 80+）进程创建可以慢到几十秒，30 秒的通用上限会在"子进程还没起来"时误报，所以这里放宽。
 */
const REAL_PROCESS_LIMIT_MS = 120_000

/**
 * 这些用例启动真实子进程。机器繁忙时（本机 load average 20+）进程创建 / 输出的延迟可以膨胀到好几秒，
 * 所以**不能**用固定的短超时去赌"子进程已经就绪"：
 * - 由子进程自己写出的标志（pid 文件）来同步，轮询到了再往下走；
 * - 超时由注入的定时器在子进程就绪之后手动触发，而不是等真实时间走完（TK-76）。
 * 唯一的真实时间上限是 REAL_PROCESS_LIMIT_MS（vitest 用例超时与就绪轮询上限），它只用来兜住真正的卡死。
 */
describe('defaultShellRunner never hangs', () => {
  /** 记下 runner 注册的定时器，由测试决定何时触发。 */
  function manualTimers(): { timers: Parameters<typeof createShellRunner>[0]; pending: Map<number, () => void>; fire(ms: number): void } {
    const pending = new Map<number, () => void>()
    return {
      pending,
      fire: (ms) => {
        const fn = pending.get(ms)
        if (!fn) throw new Error(`没有注册过 ${ms}ms 的定时器`)
        pending.delete(ms)
        fn()
      },
      timers: {
        setTimer: (fn, ms) => {
          pending.set(ms, fn)
          return ms
        },
        clearTimer: (h) => void pending.delete(h as number)
      }
    }
  }

  /** 等脚本把后台进程的 pid 写进文件（可能先看到刚创建的空文件，重试直到有数字）。 */
  async function waitForPid(file: string): Promise<number> {
    return vi.waitFor(
      async () => {
        const n = Number((await readFile(file, 'utf8')).trim())
        expect(n).toBeGreaterThan(0)
        return n
      },
      { timeout: REAL_PROCESS_LIMIT_MS - 10_000, interval: 25 }
    )
  }

  const isGone = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }

  it(
    'resolves shortly after the shell exits even if a background child keeps stdout open',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'loginenv-'))
      try {
        const pidFile = join(dir, 'bg.pid')
        // 后台 sleep 600 比用例超时（120 秒）还久：如果 runner 傻等 stdout 关闭，这个用例会超时失败。
        const r = await defaultShellRunner('/bin/sh', ['-c', `sleep 600 & echo $! > '${pidFile}'; printf MARKOUT; exit 0`], REAL_PROCESS_LIMIT_MS * 2)
        expect(r).toMatchObject({ code: 0, timedOut: false })
        expect(r.stdout).toContain('MARKOUT')
        // 退出后留下的后台进程被清理（EXIT_GRACE_MS 之后 killGroup）
        const bgPid = await waitForPid(pidFile)
        await vi.waitFor(() => expect(isGone(bgPid)).toBe(true), { timeout: 30_000, interval: 50 })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    REAL_PROCESS_LIMIT_MS
  )

  it(
    'on timeout kills the whole process group and resolves immediately',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'loginenv-'))
      try {
        const pidFile = join(dir, 'bg.pid')
        const { timers, fire, pending } = manualTimers()
        const TIMEOUT = 987_654 // 只用来在注册的定时器里认出"超时"那一个
        const result = createShellRunner(timers)('/bin/sh', ['-c', `sleep 60 & echo $! > '${pidFile}'; sleep 60`], TIMEOUT)
        // 先等子进程真的跑起来、后台进程的 pid 写出，再"让时间走到超时"——不再依赖真实耗时。
        const bgPid = await waitForPid(pidFile)
        expect(pending.has(TIMEOUT)).toBe(true)
        fire(TIMEOUT)
        const r = await result
        expect(r.timedOut).toBe(true)
        expect(r.code).toBeNull()
        // 整个进程组（含后台的 sleep）都被杀掉；SIGKILL 的回收是异步的，轮询到它消失为止。
        await vi.waitFor(() => expect(isGone(bgPid)).toBe(true), { timeout: 30_000, interval: 50 })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    REAL_PROCESS_LIMIT_MS
  )

  it(
    '子进程启动 / 输出很慢（比任何固定超时都慢）也不影响：测试等 pid 写出后才触发超时（TK-76 的失败模式回归）',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'loginenv-'))
      try {
        const pidFile = join(dir, 'bg.pid')
        const { timers, fire } = manualTimers()
        const TIMEOUT = 987_654
        // 模拟满载：后台 pid 要 1.5 秒后才写出。旧写法（真实超时 + 事后读 stdout）在这种情况下读到空 stdout、pid 为 0。
        const result = createShellRunner(timers)('/bin/sh', ['-c', `sleep 1.5; sleep 60 & echo $! > '${pidFile}'; sleep 60`], TIMEOUT)
        const bgPid = await waitForPid(pidFile)
        fire(TIMEOUT)
        expect((await result).timedOut).toBe(true)
        await vi.waitFor(() => expect(isGone(bgPid)).toBe(true), { timeout: 30_000, interval: 50 })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    REAL_PROCESS_LIMIT_MS
  )

  it(
    'shell 先退出、后台进程占着 stdout：宽限定时器到点才返回，按已收到的输出（code 0）',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'loginenv-'))
      try {
        const pidFile = join(dir, 'bg.pid')
        const { timers, pending, fire } = manualTimers()
        const TIMEOUT = 987_654
        const result = createShellRunner(timers)('/bin/sh', ['-c', `sleep 60 & echo $! > '${pidFile}'; exit 0`], TIMEOUT)
        const bgPid = await waitForPid(pidFile)
        // shell 'exit' 之后 runner 才会注册宽限定时器：等它出现，再触发
        await vi.waitFor(() => expect(pending.has(EXIT_GRACE_MS)).toBe(true), { timeout: REAL_PROCESS_LIMIT_MS - 10_000, interval: 25 })
        fire(EXIT_GRACE_MS)
        const r = await result
        expect(r).toMatchObject({ code: 0, timedOut: false })
        await vi.waitFor(() => expect(isGone(bgPid)).toBe(true), { timeout: 30_000, interval: 50 })
        // 超时定时器已被清除，之后不会再误触发
        expect(pending.has(TIMEOUT)).toBe(false)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    REAL_PROCESS_LIMIT_MS
  )
})

describe('resolveLoginEnv', () => {
  const runner =
    (r: Awaited<ReturnType<ShellRunner>>, seen?: { shell: string; args: string[]; timeoutMs: number }[]): ShellRunner =>
    async (shell, args, timeoutMs) => {
      seen?.push({ shell, args, timeoutMs })
      return r
    }

  it('runs the login interactive shell and parses the env', async () => {
    const seen: { shell: string; args: string[]; timeoutMs: number }[] = []
    const r = await resolveLoginEnv({
      shell: '/bin/zsh',
      run: runner({ stdout: `noise${MARK}${nul('PATH=/x', 'LANG=C.UTF-8')}`, code: 0, timedOut: false }, seen)
    })
    expect(r).toEqual({ env: { PATH: '/x', LANG: 'C.UTF-8' } })
    expect(seen[0].shell).toBe('/bin/zsh')
    expect(seen[0].args[0]).toBe('-ilc')
    expect(seen[0].args[1]).toContain('env -0')
    expect(seen[0].timeoutMs).toBe(5000)
  })
  it('timeout, non-zero exit, missing marker and missing PATH yield a warning without values', async () => {
    const cases: Awaited<ReturnType<ShellRunner>>[] = [
      { stdout: '', code: null, timedOut: true },
      { stdout: `${MARK}${nul('PATH=/secret-path')}`, code: 1, timedOut: false },
      { stdout: nul('PATH=/secret-path'), code: 0, timedOut: false },
      { stdout: `${MARK}${nul('LANG=x')}`, code: 0, timedOut: false }
    ]
    for (const c of cases) {
      const r = await resolveLoginEnv({ shell: '/bin/zsh', run: runner(c) })
      expect(r.env).toBeUndefined()
      expect(r.warning).toMatch(/当前进程环境/)
      expect(r.warning).not.toContain('secret-path')
    }
  })
  it(
    'real shell: /bin/sh resolves a PATH',
    async () => {
      // 这里验证的是"真实 shell 能解析出 PATH"，不是超时行为：给足时间，机器繁忙时 sh 启动慢也不会误判超时。
      const r = await resolveLoginEnv({ shell: '/bin/sh', timeoutMs: REAL_PROCESS_LIMIT_MS - 10_000 })
      expect(r.warning).toBeUndefined()
      expect(r.env?.PATH).toBeTruthy()
    },
    REAL_PROCESS_LIMIT_MS
  )
})

describe('ensureLoopbackNoProxy（TK-399）', () => {
  it('只有 HTTP_PROXY：补出 NO_PROXY（大小写各一份）', () => {
    const r = ensureLoopbackNoProxy({ HTTP_PROXY: 'http://localhost:7890' })
    expect(r.NO_PROXY).toBe('127.0.0.1,localhost,::1')
    expect(r.no_proxy).toBe('127.0.0.1,localhost,::1')
  })
  it('小写代理变量、ALL_PROXY 同样触发', () => {
    expect(ensureLoopbackNoProxy({ https_proxy: 'http://p:1' }).NO_PROXY).toBe('127.0.0.1,localhost,::1')
    expect(ensureLoopbackNoProxy({ ALL_PROXY: 'socks5://p:1' }).no_proxy).toBe('127.0.0.1,localhost,::1')
  })
  it('已有 NO_PROXY：追加缺少的项，保持原顺序', () => {
    expect(ensureLoopbackNoProxy({ HTTP_PROXY: 'http://p:1', NO_PROXY: 'foo.com' }).NO_PROXY).toBe('foo.com,127.0.0.1,localhost,::1')
  })
  it('已包含的项不重复；两个变量取并集且值一致', () => {
    const r = ensureLoopbackNoProxy({ HTTP_PROXY: 'http://p:1', NO_PROXY: 'localhost, foo.com', no_proxy: 'bar.com,127.0.0.1' })
    expect(r.NO_PROXY).toBe('localhost,foo.com,bar.com,127.0.0.1,::1')
    expect(r.no_proxy).toBe(r.NO_PROXY)
  })
  it('没有（非空）代理变量时不添加', () => {
    expect(ensureLoopbackNoProxy({ PATH: '/p' })).toEqual({ PATH: '/p' })
    expect(ensureLoopbackNoProxy({ HTTP_PROXY: '', NO_PROXY: 'foo.com' })).toEqual({ HTTP_PROXY: '', NO_PROXY: 'foo.com' })
  })
})
