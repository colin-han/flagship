import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { registerFlagshipReadTools, scrubSecrets, type FlagshipReadContext, type FlagshipReadSource } from '../../../src/main/mcp/flagshipReadTools'
import type { AppSettings, ProjectConfig } from '../../../src/shared/types'

/** 测试用密钥值：任何工具输出都不得出现 */
const SECRET_TOKEN = 'sk-test-SECRET-token-value-12345'
const SECRET_OTHER = 'another/secret+value=XYZ"quoted"'
const LEAKED_IN_ENV = 'leaked-env-token-value-999'

const project = (slug: string, o: Partial<ProjectConfig> = {}): ProjectConfig => ({
  slug,
  name: `项目 ${slug}`,
  repoPath: `/repos/${slug}-private-path`,
  mainBranch: 'develop',
  goal: `${slug} 的目标：不应对其他项目可见`,
  worktreeRoot: `/wt/${slug}`,
  sessions: [
    { role: 'architect', model: 'opus', cwd: 'repo', modelProvider: 'claude-official', workerId: 0, displayName: 'Architect', profileSlot: 'plan' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'glm', workerId: 1, displayName: 'W-M-1', contextLimit: 400000, tier: 'M', disabled: { since: '2026-12-01T00:00:00Z', reason: '测试' } }
  ],
  ...o
})

const settings: AppSettings = {
  autoUpdate: true,
  notifications: false,
  defaultModelProvider: 'claude-official',
  defaultModelProfile: 'Claude Official',
  modelProfiles: { 'Claude Official': { plan: { model: 'opus', modelProvider: 'claude-official' } } } as unknown as AppSettings['modelProfiles'],
  smartProfiles: { 智能: { kind: 'smart', gateways: [{ ip: '10.8.0.1', profile: 'Claude Official' }] } },
  modelProviders: {
    glm: {
      set: { ANTHROPIC_BASE_URL: 'https://glm.example.com/api', ANTHROPIC_AUTH_TOKEN: LEAKED_IN_ENV },
      clear: ['ANTHROPIC_API_KEY'],
      secretKeys: ['GLM_TOKEN', 'MISSING_TOKEN']
    }
  },
  sessionEnv: { PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy:8080', MY_API_KEY: LEAKED_IN_ENV }
}

const secrets = { GLM_TOKEN: SECRET_TOKEN, OTHER: SECRET_OTHER }

let cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanup) await c()
  cleanup = []
})

async function connect(extra: Partial<FlagshipReadSource> = {}, ctxExtra: Partial<FlagshipReadContext> = {}): Promise<{ call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>; logs: string[] }> {
  const logs: string[] = []
  const current = project('alpha')
  const src: FlagshipReadSource = {
    listProjects: async () => [current, project('beta', { archived: true })],
    openSlugs: () => new Set(['alpha']),
    backgroundSlugs: () => new Set(['alpha']),
    settings: () => settings,
    secrets: () => secrets,
    effective: (role) => ({
      model: role === 'architect' ? 'opus' : 'sonnet',
      modelProvider: role === 'architect' ? 'claude-official' : 'glm',
      // 槽位上限 400k 被窗口 200k 截断（architect）；worker-1 用会话自己的 400k
      contextLimit: role === 'architect' ? { limit: 200_000, source: 'slot', beforeWindow: 400_000 } : { limit: 400_000, source: 'session' }
    }),
    log: (m) => logs.push(m),
    ...extra
  }
  const server = new McpServer({ name: 't', version: '0' })
  registerFlagshipReadTools(server, { project: current, session: 'alpha-worker-1', sessionNames: { architect: 'alpha-architect', 'worker-1': 'alpha-worker-1' }, flagshipRead: src, ...ctxExtra })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'c', version: '0' })
  await Promise.all([server.connect(a), client.connect(b)])
  cleanup.push(async () => {
    await client.close()
    await server.close()
  })
  return {
    logs,
    call: async (name, args = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean }
      return { text: r.content.map((c) => c.text).join('\n'), isError: r.isError === true }
    }
  }
}

const TOOLS = ['flagship_project_list', 'flagship_project_get', 'flagship_app_settings_get', 'flagship_model_list', 'flagship_session_config_get']

describe('flagship R0 只读工具（TK-357）', () => {
  it('五个工具都注册、所有会话可调用，输出里没有任何密钥值（含转义形态）', async () => {
    const { call } = await connect()
    for (const t of TOOLS) {
      const r = await call(t)
      expect(r.isError, t).toBe(false)
      for (const v of [SECRET_TOKEN, SECRET_OTHER, JSON.stringify(SECRET_OTHER).slice(1, -1), LEAKED_IN_ENV]) expect(r.text, `${t} 泄露 ${v}`).not.toContain(v)
    }
  })

  it('flagship_model_list：base URL 照常返回；密钥变量只显示已设置 / 未设置；名字像密钥的 set 项打码', async () => {
    const { call } = await connect()
    const out = JSON.parse((await call('flagship_model_list')).text) as {
      modelProviders: Array<{ name: string; set?: Record<string, string>; secrets?: Array<{ name: string; status: string }> }>
      defaultModelProfile: string
      smartProfiles: Record<string, { gateways: Array<{ ip: string }> }>
      projectModelProfile: string | null
    }
    const glm = out.modelProviders.find((p) => p.name === 'glm')
    // Profile 槽位带 contextLimit（TK-59）：省略时显示缺省 400k
    const profiles = (await call('flagship_model_list')).text
    expect(JSON.parse(profiles)['modelProfiles']['Claude Official'].plan).toEqual({ model: 'opus', modelProvider: 'claude-official', contextLimit: 400_000 })
    expect(glm?.set?.['ANTHROPIC_BASE_URL']).toBe('https://glm.example.com/api')
    expect(glm?.set?.['ANTHROPIC_AUTH_TOKEN']).toBe('<已打码>')
    expect(glm?.secrets).toEqual([
      { name: 'GLM_TOKEN', status: '已设置' },
      { name: 'MISSING_TOKEN', status: '未设置' }
    ])
    expect(out.modelProviders[0].name).toBe('claude-official')
    expect(out.defaultModelProfile).toBe('Claude Official')
    expect(out.smartProfiles['智能'].gateways[0].ip).toBe('10.8.0.1')
    expect(out.projectModelProfile).toBeNull()
  })

  it('flagship_app_settings_get：普通设置照常返回；sessionEnv 里像密钥的变量打码；Model Provider 相关不在这里', async () => {
    const { call } = await connect()
    const out = JSON.parse((await call('flagship_app_settings_get')).text) as Record<string, unknown>
    expect(out['autoUpdate']).toBe(true)
    expect(out['notifications']).toBe(false)
    expect(out['sessionEnv']).toEqual({ PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy:8080', MY_API_KEY: '<已打码>' })
    for (const k of ['modelProviders', 'modelProfiles', 'smartProfiles', 'defaultModelProvider', 'defaultModelProfile']) expect(out).not.toHaveProperty(k)
  })

  it('跨项目只返回摘要：list 不含其他项目的路径 / 目标；get 只给本项目，没有 project 参数可读别的项目', async () => {
    const { call } = await connect()
    const list = await call('flagship_project_list')
    expect(list.text).not.toContain('private-path')
    expect(list.text).not.toContain('不应对其他项目可见')
    const out = JSON.parse(list.text) as { current: string; projects: Array<Record<string, unknown>> }
    expect(out.current).toBe('alpha')
    expect(out.projects).toEqual([
      { slug: 'alpha', name: '项目 alpha', archived: false, opened: true, background: true, sessionCount: 2 },
      { slug: 'beta', name: '项目 beta', archived: true, opened: false, background: false, sessionCount: 2 }
    ])
    const got = JSON.parse((await call('flagship_project_get')).text) as Record<string, unknown>
    expect(got['slug']).toBe('alpha')
    expect(got['repoPath']).toBe('/repos/alpha-private-path')
    expect(got['sessions']).toEqual(['architect', 'worker-1'])
    const bad = await call('flagship_project_get', { project: 'beta' })
    expect(JSON.parse(bad.text)['slug']).toBe('alpha') // 多余参数被忽略，仍只返回本项目
  })

  it('flagship_session_config_get：模型 / 槽位 / 档位 / 禁用 / 有效 context 上限与来源；role 过滤；未知角色报错', async () => {
    const { call } = await connect()
    const all = JSON.parse((await call('flagship_session_config_get')).text) as { sessions: Array<Record<string, unknown>> }
    expect(all.sessions).toHaveLength(2)
    const w = all.sessions.find((s) => s['role'] === 'worker-1')
    expect(w).toMatchObject({ session: 'alpha-worker-1', model: 'sonnet', modelProvider: 'glm', effectiveModel: 'sonnet', effectiveModelProvider: 'glm', tier: 'M', contextLimit: 400_000, contextLimitSource: 'session', contextLimitBeforeWindow: null, sessionContextLimit: 400_000, profileSlot: null, workerId: 1, displayName: 'W-M-1' })
    expect(w?.['disabled']).toMatchObject({ reason: '测试' })
    const a = all.sessions.find((s) => s['role'] === 'architect')
    expect(a).toMatchObject({ profileSlot: 'plan', effectiveModel: 'opus', effectiveModelProvider: 'claude-official', contextLimit: 200_000, contextLimitSource: 'slot', contextLimitBeforeWindow: 400_000, sessionContextLimit: null })
    const one = JSON.parse((await call('flagship_session_config_get', { role: 'architect' })).text) as { sessions: unknown[] }
    expect(one.sessions).toHaveLength(1)
    const miss = await call('flagship_session_config_get', { role: 'nope' })
    expect(miss.isError).toBe(true)
    expect(miss.text).toContain('architect')
  })

  it('等待网络确认的会话：有效模型显示说明而不是占位值', async () => {
    const { call } = await connect({ effective: () => ({ model: undefined, modelProvider: undefined }) })
    const out = JSON.parse((await call('flagship_session_config_get', { role: 'architect' })).text) as { sessions: Array<Record<string, unknown>> }
    expect(out.sessions[0]['effectiveModel']).toContain('等待网络确认')
  })

  it('每次调用记日志（调用者 + 工具名，不含密钥）；没有数据源时报错而不是崩溃', async () => {
    const { call, logs } = await connect()
    for (const t of TOOLS) await call(t)
    expect(logs).toEqual(TOOLS.map((t) => `[flagship R0] alpha-worker-1 调用 ${t}`))
    expect(logs.join('\n')).not.toContain(SECRET_TOKEN)
    const bare = await connect({}, { flagshipRead: undefined })
    const r = await bare.call('flagship_project_list')
    expect(r.isError).toBe(true)
    expect(r.text).toContain('不支持')
  })

  it('兜底擦除：上游字段里误放了密钥值（项目附加提示词）也不会出现在输出里', async () => {
    const leaky = project('alpha', { extraPrompts: { common: `请使用 ${SECRET_TOKEN} 访问` } })
    const { call } = await connect({ listProjects: async () => [leaky] }, { project: leaky })
    const r = await call('flagship_project_get')
    expect(r.text).not.toContain(SECRET_TOKEN)
    expect(r.text).toContain('<已打码>')
  })

  it('scrubSecrets：过短的值不擦（避免误伤普通文本），空值忽略', () => {
    expect(scrubSecrets('abc 12345 abcdef', { A: '12345', B: '', C: 'abcdef' })).toBe('abc 12345 <已打码>')
  })
})
