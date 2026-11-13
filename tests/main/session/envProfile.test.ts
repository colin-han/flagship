import { describe, expect, it } from 'vitest'
import { BUILTIN_PROFILES, buildSettings, buildStartArgs, cleanEnv, type StartSpec } from '../../../src/main/session/envProfile'

const baseSpec: StartSpec = {
  name: 'flagship-triage',
  model: 'opus',
  cwd: '/tmp/work',
  mcpConfigPath: '/tmp/mcp.json',
  promptFile: '/tmp/prompt.md',
  profile: BUILTIN_PROFILES['claude-official'],
  initialPrompt: '开始工作'
}

describe('cleanEnv', () => {
  it('strips CLAUDE_ and ANTHROPIC_', () => {
    const out = cleanEnv({
      ANTHROPIC_BASE_URL: 'x',
      CLAUDE_CODE_SESSION_ID: 'y',
      CLAUDE_PROFILE: 'z',
      HOME: '/home/u',
      PATH: '/usr/bin',
      FOO: 'bar'
    })
    expect(new Set(Object.keys(out))).toEqual(new Set(['HOME', 'PATH', 'TERM']))
    expect(out.TERM).toBe('xterm-256color')
  })

  it('keeps TERM and optional vars when present', () => {
    const out = cleanEnv({ USER: 'u', LANG: 'en_US.UTF-8', SHELL: '/bin/zsh', TERM: 'screen' })
    expect(out).toEqual({ USER: 'u', LANG: 'en_US.UTF-8', SHELL: '/bin/zsh', TERM: 'screen' })
  })
})

describe('cleanEnv proxy whitelist', () => {
  it('keeps proxy vars (upper and lower case) when present', () => {
    const out = cleanEnv({ PATH: '/p', HTTPS_PROXY: 'h', no_proxy: 'n', ALL_PROXY: 'a', FTP_PROXY: 'f' })
    expect(out).toMatchObject({ PATH: '/p', HTTPS_PROXY: 'h', no_proxy: 'n', ALL_PROXY: 'a' })
    expect(out.FTP_PROXY).toBeUndefined()
  })
})

describe('buildSettings with session env', () => {
  it('injects PATH/LANG/proxy as fixed entries; profile clear/set still win', () => {
    const s = buildSettings(
      { name: 'p', set: { ANTHROPIC_MODEL: 'm' }, clear: ['ANTHROPIC_BASE_URL'] },
      { PATH: '/volta/bin:/usr/bin', LANG: 'zh_CN.UTF-8', HTTPS_PROXY: 'http://p:1', ANTHROPIC_BASE_URL: 'x', ANTHROPIC_MODEL: 'y' }
    )
    expect(s.env).toEqual({
      PATH: '/volta/bin:/usr/bin',
      LANG: 'zh_CN.UTF-8',
      HTTPS_PROXY: 'http://p:1',
      ANTHROPIC_BASE_URL: '',
      ANTHROPIC_MODEL: 'm'
    })
  })
  it('buildStartArgs passes spec.sessionEnv into --settings', () => {
    const args = buildStartArgs({ ...baseSpec, sessionEnv: { PATH: '/x', LANG: 'C.UTF-8' } })
    const parsed = JSON.parse(args[args.indexOf('--settings') + 1]) as { env: Record<string, string> }
    expect(parsed.env.PATH).toBe('/x')
    expect(parsed.env.LANG).toBe('C.UTF-8')
    expect(parsed.env.ANTHROPIC_API_KEY).toBe('')
  })
})

describe('buildSettings', () => {
  it('clears and sets', () => {
    const s = buildSettings({
      name: 'p',
      set: { ANTHROPIC_BASE_URL: 'https://x' },
      clear: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']
    })
    expect(s.env.ANTHROPIC_BASE_URL).toBe('https://x')
    expect(s.env.ANTHROPIC_MODEL).toBe('')
    expect(s.crossSessionInbound).toBe('accept')
  })

  it('claude-official clears the required keys', () => {
    const { env } = buildSettings(BUILTIN_PROFILES['claude-official'])
    for (const k of [
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
      'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'
    ]) {
      expect(env[k]).toBe('')
    }
  })
})

describe('buildStartArgs', () => {
  it('includes bypass, settings and no resume by default', () => {
    const args = buildStartArgs(baseSpec)
    const i = args.indexOf('--permission-mode')
    expect(args[i + 1]).toBe('bypassPermissions')
    expect(args.slice(0, 5)).toEqual(['--bg', '-n', 'flagship-triage', '--model', 'opus'])
    const parsed = JSON.parse(args[args.indexOf('--settings') + 1]) as { crossSessionInbound: string }
    expect(parsed.crossSessionInbound).toBe('accept')
    expect(args).not.toContain('--resume')
    expect(args[args.length - 1]).toBe('开始工作')
  })

  it('includes resume before the prompt', () => {
    const args = buildStartArgs({ ...baseSpec, resumeSessionId: 'abc' })
    const i = args.indexOf('--resume')
    expect(args[i + 1]).toBe('abc')
    expect(args[args.length - 1]).toBe('开始工作')
  })
})
