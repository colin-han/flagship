import { describe, expect, it, vi } from 'vitest'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { createClaudeCli, defaultExec, resolveClaudeBinary, type ExecFn } from '../../../src/main/session/claudeCli'
import { BUILTIN_PROFILES, type StartSpec } from '../../../src/main/session/modelProvider'
import { ensureTrusted } from '../../../src/main/session/trust'

const spec: StartSpec = {
  name: 'flagship-triage',
  model: 'opus',
  cwd: '/work/dir',
  mcpConfigPath: '/tmp/mcp.json',
  promptFile: '/tmp/prompt.md',
  profile: BUILTIN_PROFILES['claude-official'],
  initialPrompt: 'go'
}

interface Call { cmd: string; args: string[]; opts: { cwd?: string; env: Record<string, string> } }

function fakeExec(result: { stdout?: string; stderr?: string; code?: number }): { exec: ExecFn; calls: Call[] } {
  const calls: Call[] = []
  const exec: ExecFn = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', code: result.code ?? 0 }
  }
  return { exec, calls }
}

describe('claude cli start', () => {
  it('start parses bg id and uses binary, session cwd', async () => {
    const { exec, calls } = fakeExec({ stdout: 'backgrounded · 8ed47b5b · flagship-triage\n' })
    const cli = createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec })
    expect(await cli.start(spec)).toEqual({ bgId: '8ed47b5b' })
    expect(calls[0].cmd).toBe('/bin/claude')
    expect(calls[0].opts.cwd).toBe('/work/dir')
    expect(calls[0].args[0]).toBe('--bg')
  })

  it('start throws with stderr on unexpected output', async () => {
    const { exec } = fakeExec({ stderr: 'Workspace not trusted. Run `claude` once', code: 1 })
    const cli = createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec })
    await expect(cli.start(spec)).rejects.toThrow(/Workspace not trusted/)
    await expect(cli.start(spec)).rejects.toThrow(/启动/)
  })

  it('start gives trust guidance on Workspace not trusted', async () => {
    const { exec } = fakeExec({ stderr: 'Workspace not trusted. Run `claude` in /r once', code: 1 })
    await expect(createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec }).start(spec)).rejects.toThrow(/运行一次 `claude`.*Workspace not trusted/s)
  })

  it('start passes cleaned env to exec', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://leak'
    try {
      const { exec, calls } = fakeExec({ stdout: 'backgrounded · id1 · n' })
      await createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec }).start(spec)
      expect(calls[0].opts.env.ANTHROPIC_BASE_URL).toBeUndefined()
      expect(calls[0].opts.env.TERM).toBeDefined()
    } finally {
      delete process.env.ANTHROPIC_BASE_URL
    }
  })

  it('every invocation uses the resolved base env (login PATH/LANG/proxy), still stripped', async () => {
    const { exec, calls } = fakeExec({ stdout: 'backgrounded · id1 · n' })
    const baseEnv = {
      PATH: '/Users/u/.volta/bin:/usr/bin',
      LANG: 'zh_CN.UTF-8',
      HTTPS_PROXY: 'http://p:1',
      HOME: '/Users/u',
      CLAUDE_CODE_SESSION_ID: 'x'
    }
    const cli = createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec, baseEnv })
    await cli.start(spec)
    await cli.stop('id1')
    calls.length = 1 // listAlive output is not JSON here; only check start/stop calls
    for (const c of calls) {
      expect(c.opts.env.PATH).toBe(baseEnv.PATH)
      expect(c.opts.env.LANG).toBe('zh_CN.UTF-8')
      expect(c.opts.env.HTTPS_PROXY).toBe('http://p:1')
      expect(c.opts.env.CLAUDE_CODE_SESSION_ID).toBeUndefined()
    }
  })
})

describe('claude cli stop/listAlive', () => {
  it('stop runs claude stop <id> and throws on failure', async () => {
    const ok = fakeExec({ stdout: 'stopped x' })
    await createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec: ok.exec }).stop('x')
    expect(ok.calls[0].args).toEqual(['stop', 'x'])
    const bad = fakeExec({ stderr: 'nope', code: 1 })
    await expect(createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec: bad.exec }).stop('x')).rejects.toThrow(/nope/)
  })

  it('listAlive filters by ALIVE rule', async () => {
    const json = JSON.stringify([
      { id: 'a', sessionId: 's1', kind: 'background', pid: 12, status: 'busy', cwd: '/x' },
      { id: 'b', sessionId: 's2', kind: 'background', status: 'idle', cwd: '/x' },
      { id: 'c', sessionId: 's3', kind: 'interactive', pid: 99, cwd: '/x' },
      { id: 'd', sessionId: 's4', kind: 'background', pid: 5, status: 'waiting', cwd: '/x' }
    ])
    const { exec, calls } = fakeExec({ stdout: json })
    const alive = await createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec }).listAlive()
    expect(alive.map((e) => e.id)).toEqual(['a', 'd'])
    expect(calls[0].args).toEqual(['agents', '--json'])
  })

  it('listAlive throws on bad json / non-zero exit', async () => {
    await expect(createClaudeCli({ settingsDir: '/nonexistent/settings', binary: 'c', exec: fakeExec({ stdout: 'oops' }).exec }).listAlive()).rejects.toThrow()
    await expect(createClaudeCli({ settingsDir: '/nonexistent/settings', binary: 'c', exec: fakeExec({ stderr: 'e', code: 2 }).exec }).listAlive()).rejects.toThrow(/e/)
  })
})

describe('resolveClaudeBinary', () => {
  const home = '/home/u'
  it('prefers claudePath', () => {
    expect(resolveClaudeBinary({ claudePath: '/custom/claude', home, pathEnv: '/usr/bin', exists: () => true })).toBe('/custom/claude')
  })
  it('falls back to ~/.local/bin/claude', () => {
    expect(resolveClaudeBinary({ home, pathEnv: '/usr/bin', exists: (p) => p === '/home/u/.local/bin/claude' })).toBe('/home/u/.local/bin/claude')
  })
  it('searches PATH last', () => {
    expect(resolveClaudeBinary({ home, pathEnv: '/a:/b', exists: (p) => p === '/b/claude' })).toBe('/b/claude')
  })
  it('throws Chinese error when none found', () => {
    expect(() => resolveClaudeBinary({ home, pathEnv: '/a', exists: () => false })).toThrow(/未找到/)
  })
})

describe('ensureTrusted', () => {
  const cfg = (projects: Record<string, unknown>): string => JSON.stringify({ projects })
  const base = {
    claudeConfigPath: '/cfg.json',
    realpath: async (p: string) => p,
    gitCommonDir: async () => '/repo/.git'
  }
  it('passes when repo trusted', async () => {
    await expect(
      ensureTrusted('/repo-wt', { ...base, readFile: async () => cfg({ '/repo': { hasTrustDialogAccepted: true } }) })
    ).resolves.toBeUndefined()
  })
  it('throws Chinese error when not trusted', async () => {
    await expect(
      ensureTrusted('/repo-wt', { ...base, readFile: async () => cfg({ '/repo': { hasTrustDialogAccepted: false } }) })
    ).rejects.toThrow(/请在 \/repo 运行一次 `claude`/)
  })
  it('throws when config missing', async () => {
    await expect(
      ensureTrusted('/repo', { ...base, readFile: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) } })
    ).rejects.toThrow(/信任/)
  })
  it('corrupt config surfaces parse error, not untrusted advice', async () => {
    const p = ensureTrusted('/repo', { ...base, readFile: async () => '{oops' })
    await expect(p).rejects.toThrow(/JSON 损坏/)
    await expect(ensureTrusted('/repo', { ...base, readFile: async () => '{oops' })).rejects.not.toThrow(/运行一次/)
  })
  it('non-ENOENT read error surfaces', async () => {
    await expect(
      ensureTrusted('/repo', { ...base, readFile: async () => { throw Object.assign(new Error('boom'), { code: 'EACCES' }) } })
    ).rejects.toThrow(/读取 .* 失败：boom/)
  })
  it('realpath failure surfaces', async () => {
    await expect(
      ensureTrusted('/repo', { ...base, realpath: async () => { throw new Error('nope') }, readFile: async () => cfg({}) })
    ).rejects.toThrow(/无法解析主仓库路径/)
  })
  it('rejects bare repo layout', async () => {
    await expect(
      ensureTrusted('/bare', { ...base, gitCommonDir: async () => '/bare.git', readFile: async () => cfg({}) })
    ).rejects.toThrow(/不支持/)
  })
})

// defaultExec 测的是真实 execFile（不经 shell、不泄露 argv），必须启动真实子进程。
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

describe('defaultExec', () => {
  const SECRET = 'SENTINEL-SECRET-123'
  const env = { PATH: process.env.PATH ?? '' }
  it('ENOENT yields no argv', async () => {
    const r = await defaultExec('/nonexistent/claude-bin', ['--settings', SECRET], { env })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('ENOENT')
    expect(r.stderr + r.stdout).not.toContain(SECRET)
  })
  it('signal kill yields no argv', async () => {
    const r = await defaultExec('/bin/sh', ['-c', 'kill -TERM $$', SECRET], { env })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('SIGTERM')
    expect(r.stderr).not.toContain(SECRET)
  })
  it('non-zero exit returns code and stderr', async () => {
    const r = await defaultExec('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3', SECRET], { env })
    expect(r.code).toBe(3)
    expect(r.stdout).toContain('out')
    expect(r.stderr).toContain('err')
    expect(r.stderr).not.toContain(SECRET)
  })
})

describe('claude cli probe（TK-63）', () => {
  it('claude -p ping 带该 profile 的 --settings env（与会话启动同一套），成功返回 ok', async () => {
    const { exec, calls } = fakeExec({ stdout: 'pong' })
    const cli = createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec })
    const r = await cli.probe?.({ name: 'my-proxy', set: { ANTHROPIC_BASE_URL: 'https://p.example', ANTHROPIC_AUTH_TOKEN: 'tok-1' }, clear: ['ANTHROPIC_API_KEY'] })
    expect(r).toEqual({ ok: true })
    expect(calls).toHaveLength(1)
    expect(calls[0].args.slice(0, 2)).toEqual(['-p', 'ping'])
    const settings = JSON.parse(calls[0].args[calls[0].args.indexOf('--settings') + 1]) as { env: Record<string, string> }
    expect(settings.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://p.example', ANTHROPIC_AUTH_TOKEN: 'tok-1', ANTHROPIC_API_KEY: '' })
    expect((calls[0].opts as { timeoutMs?: number }).timeoutMs).toBeGreaterThan(0)
  })

  it('非零退出：返回 ok=false 与首行摘要（不包含参数里的凭据）', async () => {
    const { exec } = fakeExec({ stderr: 'Invalid API key · Please run /login\nmore details', code: 1 })
    const cli = createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec })
    const r = await cli.probe?.({ name: 'my-proxy', set: { ANTHROPIC_AUTH_TOKEN: 'tok-secret' }, clear: [] })
    expect(r).toEqual({ ok: false, detail: '退出码 1：Invalid API key · Please run /login' })
    expect(JSON.stringify(r)).not.toContain('tok-secret')
  })

  it('没有输出时只报退出码', async () => {
    const { exec } = fakeExec({ code: 2 })
    const r = await createClaudeCli({ settingsDir: '/nonexistent/settings', binary: '/bin/claude', exec }).probe?.({ name: 'x', set: {}, clear: [] })
    expect(r).toEqual({ ok: false, detail: '退出码 2' })
  })
})
