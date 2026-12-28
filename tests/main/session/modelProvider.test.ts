import { describe, expect, it } from 'vitest'
import {
  BUILTIN_PROFILES,
  buildSettings,
  QUIET_STATUS_LINE,
  buildStartArgs,
  cleanEnv,
  configureProfiles,
  isKnownProfile,
  parseEnvLocal,
  profileNames,
  profileSpec,
  resolveProfile,
  type StartSpec,
  UNUSED_TOOLS
} from '../../../src/main/session/modelProvider'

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
    expect(out).toMatchObject({ PATH: '/p', HTTPS_PROXY: 'h', no_proxy: 'n,127.0.0.1,localhost,::1', ALL_PROXY: 'a' })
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
      ANTHROPIC_MODEL: 'm',
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1'
    })
  })
  it('TK-399：Provider 只设了 HTTP_PROXY 时也补出回环 NO_PROXY；profile 里的 NO_PROXY 项保留', () => {
    const only = buildSettings({ name: 'p', set: { HTTP_PROXY: 'http://localhost:7890' }, clear: [] })
    expect(only.env.NO_PROXY).toBe('127.0.0.1,localhost,::1')
    expect(only.env.no_proxy).toBe('127.0.0.1,localhost,::1')
    const withNo = buildSettings({ name: 'p', set: { HTTP_PROXY: 'http://localhost:7890', NO_PROXY: 'foo.com' }, clear: [] })
    expect(withNo.env.NO_PROXY).toBe('foo.com,127.0.0.1,localhost,::1')
    expect(buildSettings({ name: 'p', set: {}, clear: [] }).env.NO_PROXY).toBeUndefined()
  })
  it('buildStartArgs passes spec.sessionEnv into --settings', () => {
    const args = buildStartArgs({ ...baseSpec, sessionEnv: { PATH: '/x', LANG: 'C.UTF-8' } })
    const parsed = JSON.parse(args[args.indexOf('--settings') + 1]) as { env: Record<string, string> }
    expect(parsed.env.PATH).toBe('/x')
    expect(parsed.env.LANG).toBe('C.UTF-8')
    expect(parsed.env.ANTHROPIC_API_KEY).toBe('')
  })
})

describe('TK-324：禁止 EnterWorktree / ExitWorktree', () => {
  it('buildSettings 的 permissions.deny 含这两个工具，buildStartArgs 的 --settings 带上；与 profile / 其他配置并存', () => {
    const s = buildSettings(BUILTIN_PROFILES['claude-official'])
    expect(s.permissions.deny).toEqual(expect.arrayContaining(['EnterWorktree', 'ExitWorktree']))
    const args = buildStartArgs({ ...baseSpec, sessionEnv: { PATH: '/x' }, disabledPlugins: ['p@m'] })
    const parsed = JSON.parse(args[args.indexOf('--settings') + 1]) as { permissions: { deny: string[] }; env: Record<string, string>; enabledPlugins: Record<string, boolean> }
    expect(parsed.permissions.deny).toEqual(['EnterWorktree', 'ExitWorktree', ...UNUSED_TOOLS])
    expect(parsed.env.PATH).toBe('/x')
    expect(parsed.enabledPlugins).toEqual({ 'p@m': false })
  })
})

describe('D-142：关掉用不上的默认功能', () => {
  it('禁用没人用的工具、工作流和自带 skill；会话要用的工具不受影响', () => {
    const s = buildSettings(BUILTIN_PROFILES['claude-official'])
    expect(s).toMatchObject({ disableWorkflows: true, disableBundledSkills: true, skillListingMaxDescChars: 120 })
    expect(s.permissions.deny).toEqual(expect.arrayContaining(['AskUserQuestion', 'TaskCreate', 'Workflow']))
    for (const used of ['Bash', 'Read', 'Edit', 'Write', 'SendMessage', 'ListAgents', 'ToolSearch', 'Skill', 'Agent', 'Monitor', 'TaskStop', 'ScheduleWakeup', 'CronCreate', 'WebSearch']) expect(s.permissions.deny).not.toContain(used)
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

describe('会话 context 上限（TK-95）', () => {
  const envOf = (args: string[]): Record<string, string> => (JSON.parse(args[args.indexOf('--settings') + 1]) as { env: Record<string, string> }).env

  it('配置了 contextLimit：经 --settings env 注入 CLAUDE_CODE_AUTO_COMPACT_WINDOW；未配置则没有', () => {
    expect(envOf(buildStartArgs({ ...baseSpec, contextLimit: 400_000 })).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000')
    expect(envOf(buildStartArgs(baseSpec))).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW')
  })

  it('profile 的键优先于注入值（profile 仍可覆盖）', () => {
    const env = buildSettings({ name: 'x', clear: [], set: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '123456' } }, {}, { contextLimit: 400_000 }).env
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('123456')
  })
})

describe('后台会话状态栏（TK-83）', () => {
  const settingsOf = (args: string[]): Record<string, unknown> => JSON.parse(args[args.indexOf('--settings') + 1]) as Record<string, unknown>

  it('默认用安静状态栏覆盖用户级配置：命令 true、refreshInterval 600；不能是 null / 空对象（实测压不过用户级配置）；不动 hooks（TK-101）', () => {
    const s = settingsOf(buildStartArgs(baseSpec))
    expect(s.statusLine).toEqual({ type: 'command', command: 'true', refreshInterval: 600 })
    expect(s.statusLine).toEqual(QUIET_STATUS_LINE)
    expect(s).not.toHaveProperty('disableAllHooks')
    expect(buildSettings(BUILTIN_PROFILES['claude-official']).statusLine).toEqual(QUIET_STATUS_LINE)
  })

  it('新建与恢复（--resume）两条启动路径都带状态栏覆盖（TK-101）', () => {
    const fresh = settingsOf(buildStartArgs(baseSpec))
    const resumed = buildStartArgs({ ...baseSpec, resumeSessionId: 'abc-123' })
    expect(resumed).toContain('--resume')
    expect(settingsOf(resumed).statusLine).toEqual(fresh.statusLine)
  })

  it('disabledPlugins：输出 enabledPlugins {id:false}（新建与 --resume 都带）；空 / 缺省不输出该键（TK-143）', () => {
    const ids = ['cc-plugin-you-should-know@builtin', 'foo@bar']
    const expected = { 'cc-plugin-you-should-know@builtin': false, 'foo@bar': false }
    expect(settingsOf(buildStartArgs({ ...baseSpec, disabledPlugins: ids })).enabledPlugins).toEqual(expected)
    expect(settingsOf(buildStartArgs({ ...baseSpec, disabledPlugins: ids, resumeSessionId: 'abc' })).enabledPlugins).toEqual(expected)
    expect(settingsOf(buildStartArgs({ ...baseSpec, disabledPlugins: [] }))).not.toHaveProperty('enabledPlugins')
    expect(settingsOf(buildStartArgs(baseSpec))).not.toHaveProperty('enabledPlugins')
  })

  it('followUserStatusLine=true：不写 statusLine，跟随用户配置', () => {
    const s = settingsOf(buildStartArgs({ ...baseSpec, followUserStatusLine: true }))
    expect(s).not.toHaveProperty('statusLine')
    expect(s.crossSessionInbound).toBe('accept')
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

describe('自定义 profile 注册表与 .env.local', () => {
  const custom = { 'my-proxy': { set: { ANTHROPIC_BASE_URL: 'https://p.example' }, clear: ['ANTHROPIC_API_KEY'], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] } }

  it('parseEnvLocal：KEY=value、export、引号、注释与空行', () => {
    expect(parseEnvLocal('# c\n\nA=1\nexport B="two words"\nC=\'x\'\n bad line\nD = spaced \n')).toEqual({ A: '1', B: 'two words', C: 'x', D: 'spaced' })
  })

  it('注册后可识别；内置在前；resolveProfile 把 secretKeys 的值并入 set；profileSpec 不含值', () => {
    configureProfiles({ custom, loadSecrets: () => ({ ANTHROPIC_AUTH_TOKEN: 'tok-123' }) })
    expect(isKnownProfile('my-proxy')).toBe(true)
    expect(isKnownProfile('nope')).toBe(false)
    expect(profileNames()).toEqual(['claude-official', 'my-proxy'])
    expect(resolveProfile('my-proxy')).toEqual({
      name: 'my-proxy',
      set: { ANTHROPIC_BASE_URL: 'https://p.example', ANTHROPIC_AUTH_TOKEN: 'tok-123' },
      clear: ['ANTHROPIC_API_KEY']
    })
    const spec = profileSpec('my-proxy')
    expect(spec).toEqual({ clear: ['ANTHROPIC_API_KEY'], setKeys: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] })
    expect(JSON.stringify(spec)).not.toContain('tok-123')
    // 内置 profile 不受影响
    expect(resolveProfile('claude-official')).toBe(BUILTIN_PROFILES['claude-official'])
    // 启动参数里带上并入后的变量
    const args = buildStartArgs({ ...baseSpec, profile: resolveProfile('my-proxy') ?? baseSpec.profile })
    expect(JSON.parse(args[args.indexOf('--settings') + 1]).env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: 'tok-123', ANTHROPIC_API_KEY: '' })
  })

  it('.env.local 缺少 secretKeys 时抛出，指明缺哪些键（不含值）', () => {
    configureProfiles({ custom, loadSecrets: () => ({}) })
    expect(() => resolveProfile('my-proxy')).toThrow('ANTHROPIC_AUTH_TOKEN')
    configureProfiles({ custom: {}, loadSecrets: () => ({}) })
    expect(resolveProfile('my-proxy')).toBeUndefined()
    expect(profileNames()).toEqual(['claude-official'])
  })
})
