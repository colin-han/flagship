import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LANG,
  buildSessionEnv,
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

describe('defaultShellRunner never hangs', () => {
  it('resolves shortly after the shell exits even if a background child keeps stdout open', async () => {
    const t0 = Date.now()
    const r = await defaultShellRunner('/bin/sh', ['-c', 'sleep 30 & printf MARKOUT; exit 0'], 5000)
    // 远小于后台 sleep 的 30 秒即可；留足余量避免整套并行跑时机器繁忙导致偶发失败
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(r).toMatchObject({ code: 0, timedOut: false })
    expect(r.stdout).toContain('MARKOUT')
  })
  it('on timeout kills the whole process group and resolves immediately', async () => {
    const t0 = Date.now()
    // 超时给足 2.5 秒：机器繁忙时 sh 可能来不及在 800ms 内输出后台 pid（曾偶发 stdout 为空）
    const r = await defaultShellRunner('/bin/sh', ['-c', 'sleep 30 & echo $!; sleep 30'], 2500)
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(r.timedOut).toBe(true)
    const bgPid = Number(r.stdout.trim())
    expect(bgPid).toBeGreaterThan(0)
    await new Promise((res) => setTimeout(res, 200))
    expect(() => process.kill(bgPid, 0)).toThrow()
  })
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
  it('real shell: /bin/sh resolves a PATH', async () => {
    const r = await resolveLoginEnv({ shell: '/bin/sh' })
    expect(r.warning).toBeUndefined()
    expect(r.env?.PATH).toBeTruthy()
  })
})
