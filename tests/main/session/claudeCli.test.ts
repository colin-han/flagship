import { describe, expect, it } from 'vitest'
import { createClaudeCli, resolveClaudeBinary, type ExecFn } from '../../../src/main/session/claudeCli'
import { BUILTIN_PROFILES, type StartSpec } from '../../../src/main/session/envProfile'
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
    const cli = createClaudeCli({ binary: '/bin/claude', exec })
    expect(await cli.start(spec)).toEqual({ bgId: '8ed47b5b' })
    expect(calls[0].cmd).toBe('/bin/claude')
    expect(calls[0].opts.cwd).toBe('/work/dir')
    expect(calls[0].args[0]).toBe('--bg')
  })

  it('start throws with stderr on unexpected output', async () => {
    const { exec } = fakeExec({ stderr: 'Workspace not trusted. Run `claude` once', code: 1 })
    const cli = createClaudeCli({ binary: '/bin/claude', exec })
    await expect(cli.start(spec)).rejects.toThrow(/Workspace not trusted/)
    await expect(cli.start(spec)).rejects.toThrow(/启动/)
  })

  it('start passes cleaned env to exec', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://leak'
    try {
      const { exec, calls } = fakeExec({ stdout: 'backgrounded · id1 · n' })
      await createClaudeCli({ binary: '/bin/claude', exec }).start(spec)
      expect(calls[0].opts.env.ANTHROPIC_BASE_URL).toBeUndefined()
      expect(calls[0].opts.env.TERM).toBeDefined()
    } finally {
      delete process.env.ANTHROPIC_BASE_URL
    }
  })
})

describe('claude cli stop/listAlive', () => {
  it('stop runs claude stop <id> and throws on failure', async () => {
    const ok = fakeExec({ stdout: 'stopped x' })
    await createClaudeCli({ binary: '/bin/claude', exec: ok.exec }).stop('x')
    expect(ok.calls[0].args).toEqual(['stop', 'x'])
    const bad = fakeExec({ stderr: 'nope', code: 1 })
    await expect(createClaudeCli({ binary: '/bin/claude', exec: bad.exec }).stop('x')).rejects.toThrow(/nope/)
  })

  it('listAlive filters by ALIVE rule', async () => {
    const json = JSON.stringify([
      { id: 'a', sessionId: 's1', kind: 'background', pid: 12, status: 'busy', cwd: '/x' },
      { id: 'b', sessionId: 's2', kind: 'background', status: 'idle', cwd: '/x' },
      { id: 'c', sessionId: 's3', kind: 'interactive', pid: 99, cwd: '/x' },
      { id: 'd', sessionId: 's4', kind: 'background', pid: 5, status: 'waiting', cwd: '/x' }
    ])
    const { exec, calls } = fakeExec({ stdout: json })
    const alive = await createClaudeCli({ binary: '/bin/claude', exec }).listAlive()
    expect(alive.map((e) => e.id)).toEqual(['a', 'd'])
    expect(calls[0].args).toEqual(['agents', '--json'])
  })

  it('listAlive throws on bad json / non-zero exit', async () => {
    await expect(createClaudeCli({ binary: 'c', exec: fakeExec({ stdout: 'oops' }).exec }).listAlive()).rejects.toThrow()
    await expect(createClaudeCli({ binary: 'c', exec: fakeExec({ stderr: 'e', code: 2 }).exec }).listAlive()).rejects.toThrow(/e/)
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
      ensureTrusted('/repo', { ...base, readFile: async () => { throw new Error('ENOENT') } })
    ).rejects.toThrow(/信任/)
  })
  it('rejects bare repo layout', async () => {
    await expect(
      ensureTrusted('/bare', { ...base, gitCommonDir: async () => '/bare.git', readFile: async () => cfg({}) })
    ).rejects.toThrow(/不支持/)
  })
})
