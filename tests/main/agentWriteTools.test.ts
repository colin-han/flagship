import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRequest } from '../../src/shared/agentControl'
import { AGENT_REQUESTS_FILE, AgentControlService } from '../../src/main/agentControl/agentControlService'
import { planProjectArchive, SecretVault, type MiscDeps, type WorkerAddInput } from '../../src/main/agentControl/miscTools'
import type { ProjectUpdateInput } from '../../src/main/agentControl/projectUpdate'
import { agentToolHandler, type AgentWriteDeps } from '../../src/main/controller/agentControlOps'
import { registerAgentTools } from '../../src/main/mcp/agentTools'
import type { AppSettings, ProjectConfig, SessionConfig, SettingsPatch } from '../../src/shared/types'
import type { SessionPatch } from '../../src/main/project/workers'

const SECRET = 'sk-live-SUPER-SECRET-value-98765'

const architect: SessionConfig = { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official', workerId: 0, displayName: 'Architect' }
const worker2: SessionConfig = { role: 'w-2', kind: 'worker', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official', workerId: 2, displayName: 'W-M-1' }
const sessionNames = { architect: 'alpha-architect', 'w-2': 'alpha-worker-2', triage: 'alpha-triage' }

interface Env {
  call: (tool: string, args: Record<string, unknown>, session?: string) => Promise<{ text: string; isError: boolean }>
  svc: AgentControlService
  calls: string[]
  cfg: { project: ProjectConfig; settings: AppSettings; secrets: Record<string, string>; roster: string[]; archived: boolean; closed: boolean; removable: string | undefined; createResult: { ok: true } | { ok: false; message: string } }
  vault: SecretVault
  injected: string[]
  timeline: string[]
  decide: (id: string, approve: boolean, grant?: boolean) => Promise<AgentRequest>
  file: string
}

let dir = ''
let logs: string[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agent-write-'))
  logs = []
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

function make(): Env {
  const calls: string[] = []
  const cfg: Env['cfg'] = {
    project: { slug: 'alpha', name: 'Alpha', repoPath: '/r', mainBranch: 'develop', goal: 'g', worktreeRoot: '/w', themeColor: '#112233', sessions: [architect, worker2] },
    settings: { notifications: true, modelProviders: { glm: { set: { ANTHROPIC_BASE_URL: 'https://old.example/api' }, clear: [], secretKeys: ['GLM_TOKEN'] } }, modelProfiles: { P: {} } as unknown as AppSettings['modelProfiles'], defaultModelProvider: 'claude-official' } as AppSettings,
    secrets: {},
    roster: ['alpha-architect', 'alpha-worker-2'],
    archived: false,
    closed: false,
    removable: undefined,
    createResult: { ok: true }
  }
  const vault = new SecretVault()
  const injected: string[] = []
  const timeline: string[] = []
  const write: AgentWriteDeps = {
    session: {
      sessions: () => cfg.project.sessions,
      label: (r) => r,
      validate: async () => undefined,
      update: async (role: string, patch: SessionPatch) => {
        calls.push(`session.update ${role} ${JSON.stringify(patch)}`)
        cfg.project = { ...cfg.project, sessions: cfg.project.sessions.map((s) => (s.role === role ? ({ ...s, ...patch } as SessionConfig) : s)) }
      },
      setDisabled: async () => undefined
    },
    project: {
      project: () => cfg.project,
      hasProfile: (n) => n === 'P',
      update: async (patch: ProjectUpdateInput) => {
        calls.push(`project.update ${JSON.stringify(patch)}`)
        const next: Record<string, unknown> = { ...cfg.project, ...patch }
        for (const [k, v] of Object.entries(patch)) if (v === null) delete next[k]
        cfg.project = next as unknown as ProjectConfig
      }
    },
    settings: {
      settings: () => cfg.settings,
      update: async (patch: SettingsPatch) => {
        calls.push(`settings.update ${JSON.stringify(patch)}`)
        cfg.settings = { ...cfg.settings, ...(patch as Partial<AppSettings>) }
      }
    },
    misc: {
      project: () => cfg.project,
      label: (r) => r,
      vault,
      validateNewWorker: async (i: WorkerAddInput) => {
        if (i.model === 'bad') throw new Error('未知模型 bad')
      },
      addWorker: async (i: WorkerAddInput) => {
        calls.push(`addWorker ${JSON.stringify(i)}`)
        cfg.project = { ...cfg.project, sessions: [...cfg.project.sessions, { role: 'w-3', kind: 'worker', model: i.model, cwd: 'worktree', modelProvider: i.modelProvider, workerId: 3, displayName: i.name ?? 'auto' }] }
        return { role: 'w-3' }
      },
      checkRemovable: async () => {
        if (cfg.removable) throw new Error(cfg.removable)
      },
      removeWorker: async (r) => {
        calls.push(`removeWorker ${r}`)
        cfg.project = { ...cfg.project, sessions: cfg.project.sessions.filter((s) => s.role !== r) }
      },
      projectExists: async (s) => s === 'taken',
      validateSlug: (s) => {
        if (!/^[a-z][a-z0-9-]{1,30}$/.test(s)) throw new Error(`项目标识 "${s}" 不合法`)
      },
      defaultWorktreeRoot: (s) => `/home/u/.flagship/worktrees/${s}`,
      defaultSessions: () => [
        { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official' },
        { role: 'worker-1', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official' }
      ],
      hasProfile: (n) => n === 'P',
      createProject: async (c: ProjectConfig, o) => {
        calls.push(`createProject ${c.slug} ${JSON.stringify(o)}`)
        lastCreated = c
        return cfg.createResult
      },
      isClosedOrArchived: () => ({ closed: cfg.closed, archived: cfg.archived }),
      closeProject: async () => void calls.push('closeProject'),
      archivePreview: async () => ({
        slug: 'alpha',
        name: 'Alpha',
        worktrees: [{ role: 'worker-1', session: 'alpha-worker-1', label: 'W-1（W-H-1）', path: '/w/worker-1', exists: true, branch: 'task/x', dirtyFiles: 3, bytes: 2 * 1024 ** 3 }],
        dataBytes: 1024 ** 2,
        estimatedArchiveBytes: 1024 ** 2,
        estimatedFreedBytes: 2 * 1024 ** 3,
        archivePath: '/data/archives/alpha-x.tar.gz',
        freeBytes: 1024 ** 4
      }),
      setArchived: async (a) => {
        calls.push(`setArchived ${a}`)
        cfg.archived = a
      },
      roster: () => cfg.roster,
      restartAll: async (o, actor) => {
        calls.push(`restartAll ${JSON.stringify(o)} ${actor}`)
        return 'ok'
      },
      secretIsSet: (n) => (cfg.secrets[n] ?? '') !== '',
      setSecret: async (n, v) => {
        calls.push(`setSecret ${n} len=${v.length}`)
        lastSecretValue = v
        cfg.secrets[n] = v
      }
    } satisfies MiscDeps
  }
  const svc = new AgentControlService({
    dir,
    project: () => ({ slug: 'alpha', name: 'Alpha' }),
    handler: (tool) => agentToolHandler(write, tool),
    inject: (_s, _k, text) => void injected.push(text),
    timeline: async (e) => void timeline.push(e.text),
    onChange: () => undefined,
    sessionEpoch: () => 'bg-1',
    setTimer: () => 0,
    clearTimer: () => undefined
  })
  const call: Env['call'] = async (tool, args, session = 'alpha-architect') => {
    const server = new McpServer({ name: 't', version: '1' })
    registerAgentTools(server, { project: cfg.project, session, sessionNames, agentControl: svc, agentWrite: write })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'c', version: '1' })
    await client.connect(b)
    const r = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    await client.close()
    return { text: r.content[0].text, isError: r.isError === true }
  }
  return { call, svc, calls, cfg, vault, injected, timeline, decide: (id, approve, grant) => svc.decide(id, { approve, ...(grant ? { grant } : {}) }), file: join(dir, AGENT_REQUESTS_FILE) }
}
let lastCreated: ProjectConfig | undefined
let lastSecretValue: string | undefined
const idOf = (text: string): string => /C-\d+/.exec(text)?.[0] ?? ''
const R = 'reason'

describe('调用方校验（全部写入类工具）', () => {
  const tools: Array<[string, Record<string, unknown>]> = [
    ['flagship_project_update', { name: 'X' }],
    ['flagship_worker_add', { model: 'm', modelProvider: 'p' }],
    ['flagship_worker_remove', { worker: 'W-2' }],
    ['flagship_project_create', { slug: 'beta', name: 'B', repoPath: '/b', mainBranch: 'main', goal: 'g' }],
    ['flagship_project_close', {}],
    ['flagship_project_archive', {}],
    ['flagship_sessions_restart_all', {}],
    ['flagship_app_settings_update', { settings: { notifications: false } }],
    ['flagship_model_upsert', { defaultModelProvider: 'claude-official' }],
    ['flagship_secret_set', { name: 'GLM_TOKEN', value: SECRET }]
  ]
  it('非 Architect 一律被拒，不进入确认；Architect 传其他项目也被拒', async () => {
    const e = make()
    for (const [tool, args] of tools) {
      const denied = await e.call(tool, { ...args, reason: R }, 'alpha-worker-2')
      expect(denied.isError, tool).toBe(true)
      expect(denied.text, tool).toContain('仅 Architect 可用')
      if (tool !== 'flagship_project_create') {
        const cross = await e.call(tool, { ...args, reason: R, project: 'beta' })
        expect(cross.isError, tool).toBe(true)
        expect(cross.text, tool).toContain('只能修改你所在的项目')
      }
    }
    expect(await e.svc.list()).toHaveLength(0)
    expect(e.vault.size()).toBe(0)
  })
})

describe('flagship_project_update', () => {
  it('R1：批准后按字段写入；与当前值相同的忽略；全部相同报错', async () => {
    const e = make()
    const r = await e.call('flagship_project_update', { name: 'Alpha2', goal: 'g', themeColor: '#112233', releaseBranch: 'dev', reason: R })
    expect(r.isError).toBe(false)
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R1')
    expect(req.ops.map((o) => o.field).sort()).toEqual(['name', 'releaseBranch'])
    const done = await e.decide(req.id, true)
    expect(done.status).toBe('approved')
    expect(e.calls).toHaveLength(2)
    expect(e.calls.some((c) => c.includes('"name":"Alpha2"'))).toBe(true)
    const same = await e.call('flagship_project_update', { name: 'Alpha2', reason: R })
    expect(same.isError).toBe(true)
    expect(same.text).toContain('没有任何改动')
  })

  it('参数校验：主题色 / 名称 / 未知 Profile / 清除必填项', async () => {
    const e = make()
    expect((await e.call('flagship_project_update', { themeColor: 'red', reason: R })).text).toContain('#rrggbb')
    expect((await e.call('flagship_project_update', { name: '  ', reason: R })).isError).toBe(true)
    expect((await e.call('flagship_project_update', { modelProfile: 'nope', reason: R })).text).toContain('未知的模型 Profile')
    expect((await e.call('flagship_project_update', { goal: null, reason: R })).isError).toBe(true) // 必填项不能清除（zod 直接拒绝）
    expect((await e.call('flagship_project_update', { artifactDir: '../etc', reason: R })).isError).toBe(true)
  })

  it('目标在确认前被改动 → stale，不写入', async () => {
    const e = make()
    const r = await e.call('flagship_project_update', { name: 'Alpha2', reason: R })
    e.cfg.project = { ...e.cfg.project, name: '被人改过' }
    const done = await e.decide(idOf(r.text), true)
    expect(done.status).toBe('stale')
    expect(e.calls).toEqual([])
  })

  it('含 worktreeSetup 升为 R2，且「30 分钟免确认」对它无效', async () => {
    const e = make()
    const r = await e.call('flagship_project_update', { worktreeSetup: { command: './setup.sh' }, reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    expect(req.ops[0].warn).toBe(true)
    await e.decide(req.id, true, true)
    expect(e.svc.grants()).toHaveLength(0)
    const again = await e.call('flagship_project_update', { worktreeSetup: { command: './other.sh' }, reason: R })
    expect(again.text).toContain('等用户在界面确认')
  })
})

describe('flagship_project_update：合并检查（TK-421）', () => {
  const mergeChecks = { commands: [' yarn lint ', 'yarn test'], tiers: [{ name: 'docs-only', when: ['docs/**'], commands: [] }], notes: 'n' }

  const S = '合并前跑 lint 和测试。'

  it('改了检查命令没有 summary 就拒绝；带上时存进请求（TK-723）', async () => {
    const e = make()
    for (const patch of [{ mergeChecks }, { subRepos: [{ path: 'libs/web', checks: ['make test'] }] }]) {
      expect((await e.call('flagship_project_update', { ...patch, reason: R })).text).toContain('summary')
      expect((await e.call('flagship_project_update', { ...patch, summary: '  ', reason: R })).isError).toBe(true)
    }
    expect(await e.svc.list()).toHaveLength(0)
    const r = await e.call('flagship_project_update', { mergeChecks, summary: S, reason: R })
    expect((await e.svc.get(idOf(r.text)))?.summary).toBe(S)
    expect((await e.call('flagship_project_update', { subRepos: [{ path: 'libs/web' }], reason: R })).isError).toBe(false)
    expect((await e.call('flagship_project_create', { slug: 'beta', name: 'Beta', repoPath: '/repo', mainBranch: 'main', goal: 'G', mergeChecks, reason: R })).text).toContain('summary')
  })

  it('含 mergeChecks 升为 R2（标红），免确认无效；批准后写入规整后的值；null 清除', async () => {
    const e = make()
    const r = await e.call('flagship_project_update', { mergeChecks, name: 'Alpha2', reason: R, summary: S })
    expect(r.isError).toBe(false)
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    const op = req.ops.find((o) => o.field === 'mergeChecks')
    expect(op?.warn).toBe(true)
    expect(op?.fieldLabel).toBe('合并检查')
    expect(op?.after).toEqual({ commands: ['yarn lint', 'yarn test'], tiers: [{ name: 'docs-only', when: ['docs/**'], commands: [] }], notes: 'n' })
    expect((await e.decide(req.id, true, true)).status).toBe('approved')
    expect(e.svc.grants()).toHaveLength(0)
    expect(e.cfg.project.mergeChecks?.commands).toEqual(['yarn lint', 'yarn test'])
    // 与当前值相同（规整后）→ 没有改动
    expect((await e.call('flagship_project_update', { mergeChecks, reason: R, summary: S })).text).toContain('没有任何改动')
    const clear = await e.call('flagship_project_update', { mergeChecks: null, reason: R, summary: S })
    const creq = (await e.svc.get(idOf(clear.text))) as AgentRequest
    expect(creq.level).toBe('R2')
    expect((await e.decide(creq.id, true)).status).toBe('approved')
    expect(e.cfg.project.mergeChecks).toBeUndefined()
  })

  it('全量测试：不被参数校验丢弃，确认对照里可见，批准后写入', async () => {
    const e = make()
    const mergeChecks = { commands: ['yarn lint'], full: { commands: [{ run: 'yarn e2e', retry: 'yarn e2e {files}' }], nightly: true, nightlyAt: '21:30' } }
    const r = await e.call('flagship_project_update', { mergeChecks, reason: R, summary: S })
    expect(r.isError).toBe(false)
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.ops.find((o) => o.field === 'mergeChecks')?.after).toEqual(mergeChecks)
    expect((await e.decide(req.id, true)).status).toBe('approved')
    expect(e.cfg.project.mergeChecks).toEqual(mergeChecks)
    // 与当前值相同 → 没有改动
    expect((await e.call('flagship_project_update', { mergeChecks, reason: R, summary: S })).text).toContain('没有任何改动')
    for (const full of [{ commands: [] }, { commands: [{ run: 'a', retry: 'a' }] }, { commands: [{ run: 'a' }], nightlyAt: '25:00' }])
      expect((await e.call('flagship_project_update', { mergeChecks: { commands: ['yarn lint'], full }, reason: R, summary: S })).isError).toBe(true)
  })

  it('参数不合法直接报错，不进入确认', async () => {
    const e = make()
    expect((await e.call('flagship_project_update', { mergeChecks: { commands: [] }, reason: R, summary: S })).isError).toBe(true)
    expect((await e.call('flagship_project_update', { mergeChecks: { commands: ['a\nb'] }, reason: R, summary: S })).text).toContain('单行')
    expect((await e.call('flagship_project_update', { mergeChecks: { commands: ['a'], tiers: [{ name: 'x', when: ['a'], commands: [] }, { name: 'X', when: ['b'], commands: [] }] }, reason: R, summary: S })).text).toContain('名称重复')
    expect((await e.call('flagship_project_update', { mergeChecks: { commands: ['a'], tiers: [{ name: 'x', when: [], commands: [] }] }, reason: R, summary: S })).isError).toBe(true)
    expect(await e.svc.list()).toHaveLength(0)
  })

  it('flagship_project_create 带 mergeChecks：确认弹窗有标红展示行，创建配置里是规整后的值；不合法直接报错', async () => {
    const e = make()
    const base = { slug: 'beta', name: 'Beta', repoPath: '/repos/beta', mainBranch: 'main', goal: 'G', reason: R, summary: S }
    const r = await e.call('flagship_project_create', { ...base, mergeChecks })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    const row = req.ops.find((o) => o.field === 'create:mergeChecks')
    expect(row?.warn).toBe(true)
    expect((await e.decide(req.id, true)).status).toBe('approved')
    expect(lastCreated?.mergeChecks?.commands).toEqual(['yarn lint', 'yarn test'])
    expect((await e.call('flagship_project_create', { ...base, slug: 'gamma', mergeChecks: { commands: ['  '] } })).text).toContain('为空')
  })
})

describe('flagship_session_update 新字段', () => {
  it('模型 / Provider / 槽位 / 档位：批准后写入；槽位 null = 解除绑定', async () => {
    const e = make()
    const r = await e.call('flagship_session_update', { session: 'W-2', model: 'opus', modelProvider: 'glm', profileSlot: 'worker-high', tier: 'H', reason: R })
    expect(r.isError).toBe(false)
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.ops.map((o) => o.field).sort()).toEqual(['model', 'modelProvider', 'profileSlot', 'tier'])
    expect((await e.decide(req.id, true)).status).toBe('approved')
    const s = e.cfg.project.sessions.find((x) => x.role === 'w-2')
    expect(s).toMatchObject({ model: 'opus', modelProvider: 'glm', profileSlot: 'worker-high', tier: 'H' })
    const un = await e.call('flagship_session_update', { session: 'W-2', profileSlot: null, tier: null, reason: R })
    expect((await e.decide(idOf(un.text), true)).status).toBe('approved')
    expect((await e.call('flagship_session_update', { session: 'W-2', tier: 'X', reason: R })).isError).toBe(true)
  })
})

describe('flagship_worker_add / worker_remove', () => {
  it('worker_add：R1，批准后新增；校验失败不进入确认；列表变化 → stale', async () => {
    const e = make()
    expect((await e.call('flagship_worker_add', { model: 'bad', modelProvider: 'p', reason: R })).text).toContain('未知模型')
    const r = await e.call('flagship_worker_add', { model: 'sonnet', modelProvider: 'claude-official', name: 'W-X', tier: 'M', reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R1')
    expect((await e.decide(req.id, true)).status).toBe('approved')
    expect(e.calls[0]).toContain('addWorker')
    expect(e.calls[0]).toContain('"name":"W-X"')
    const r2 = await e.call('flagship_worker_add', { model: 'sonnet', modelProvider: 'claude-official', reason: R })
    e.cfg.project = { ...e.cfg.project, sessions: [...e.cfg.project.sessions, { role: 'w-9', kind: 'worker', model: 'm', cwd: 'worktree', modelProvider: 'p', workerId: 9, displayName: 'N' }] }
    expect((await e.decide(idOf(r2.text), true)).status).toBe('stale')
  })

  it('worker_remove：R2，有未完成任务时直接报错；批准后删除；不可免确认', async () => {
    const e = make()
    e.cfg.removable = 'alpha-worker-2 还有未完成的任务'
    expect((await e.call('flagship_worker_remove', { worker: 'W-2', reason: R })).text).toContain('未完成的任务')
    e.cfg.removable = undefined
    expect((await e.call('flagship_worker_remove', { worker: 'nobody', reason: R })).text).toContain('未知的会话')
    const r = await e.call('flagship_worker_remove', { worker: 'W-2', reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    expect((await e.decide(req.id, true, true)).status).toBe('approved')
    expect(e.calls).toEqual(['removeWorker w-2'])
    expect(e.svc.grants()).toHaveLength(0)
  })
})

describe('flagship_project_create', () => {
  it('R2：默认 worktree 根目录与默认会话；带 Profile 时按槽位绑定；批准后创建且不绑定窗口', async () => {
    const e = make()
    const r = await e.call('flagship_project_create', { slug: 'beta', name: 'Beta', repoPath: '/repos/beta', mainBranch: 'main', goal: 'G', modelProfile: 'P', createMainBranchFrom: 'master', reason: R })
    expect(r.isError).toBe(false)
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    expect(req.ops.length).toBeGreaterThan(4) // 展示行
    const done = await e.decide(req.id, true)
    expect(done.status).toBe('approved')
    expect(e.calls).toEqual(['createProject beta {"createMainBranchFrom":"master"}'])
    expect(lastCreated).toMatchObject({ slug: 'beta', worktreeRoot: '/home/u/.flagship/worktrees/beta', modelProfile: 'P' })
    expect(lastCreated?.sessions.map((s) => s.profileSlot)).toEqual(['plan', 'worker-high'])
  })

  it('校验：已存在 / 非法 slug / 相对路径 / 未知 Profile 直接报错；创建失败 → failed', async () => {
    const e = make()
    const base = { name: 'B', repoPath: '/b', mainBranch: 'main', goal: 'g', reason: R }
    expect((await e.call('flagship_project_create', { ...base, slug: 'taken' })).text).toContain('已存在')
    expect((await e.call('flagship_project_create', { ...base, slug: 'Bad_Slug' })).text).toContain('不合法')
    expect((await e.call('flagship_project_create', { ...base, slug: 'beta', repoPath: 'rel' })).text).toContain('绝对路径')
    expect((await e.call('flagship_project_create', { ...base, slug: 'beta', modelProfile: 'nope' })).text).toContain('未知的模型 Profile')
    e.cfg.createResult = { ok: false, message: '主工作分支 main 不存在' }
    const r = await e.call('flagship_project_create', { ...base, slug: 'beta' })
    const done = await e.decide(idOf(r.text), true)
    expect(done.status).toBe('failed')
    expect(done.error).toContain('主工作分支 main 不存在')
  })
})

describe('close / archive / restart_all', () => {
  it('close：R2，批准后关闭；已关闭时报错', async () => {
    const e = make()
    const r = await e.call('flagship_project_close', { reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    expect((await e.decide(req.id, true)).status).toBe('approved')
    expect(e.calls).toEqual(['closeProject'])
    e.cfg.closed = true
    expect((await e.call('flagship_project_close', { reason: R })).text).toContain('已经是关闭状态')
  })

  it('archive：默认归档；取消归档；状态已是目标值时报错；状态变化 → stale', async () => {
    const e = make()
    const r = await e.call('flagship_project_archive', { reason: R })
    expect((await e.decide(idOf(r.text), true)).status).toBe('approved')
    expect(e.calls).toEqual(['setArchived true'])
    // D-69：确认弹窗的「之后」带预检摘要
    const after = String(((await e.svc.get(idOf(r.text))) as AgentRequest).ops[0]?.after)
    expect(after).toContain('删除 1 个 worktree')
    expect(after).toContain('未提交改动打包保存（恢复时放回）：W-1（W-H-1） 3 个文件')
    expect(after).toContain('预计释放 2.0 GB')
    expect((await e.call('flagship_project_archive', { reason: R })).text).toContain('已经归档')
    const un = await e.call('flagship_project_archive', { archived: false, reason: R })
    e.cfg.archived = false
    expect((await e.decide(idOf(un.text), true)).status).toBe('stale')
  })

  it('restart_all：R2，批准后带参数重启；会话名单变化 → stale', async () => {
    const e = make()
    const r = await e.call('flagship_sessions_restart_all', { fresh: true, onlyIdle: true, reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    expect((await e.decide(req.id, true)).status).toBe('approved')
    expect(e.calls).toEqual(['restartAll {"fresh":true,"onlyIdle":true} alpha-architect'])
    const r2 = await e.call('flagship_sessions_restart_all', { reason: R })
    e.cfg.roster = [...e.cfg.roster, 'alpha-worker-3']
    expect((await e.decide(idOf(r2.text), true)).status).toBe('stale')
  })
})

describe('flagship_app_settings_update', () => {
  it('R2：批准后写入；null = 恢复默认；未开放的键 / 类型错误直接拒绝', async () => {
    const e = make()
    const r = await e.call('flagship_app_settings_update', { settings: { notifications: false, taskReviewIntervalMin: 15 }, reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    expect((await e.decide(req.id, true)).status).toBe('approved')
    expect(e.cfg.settings).toMatchObject({ notifications: false, taskReviewIntervalMin: 15 })
    const reset = await e.call('flagship_app_settings_update', { settings: { notifications: null }, reason: R })
    expect((await e.decide(idOf(reset.text), true)).status).toBe('approved')
    expect(e.calls[e.calls.length - 1]).toBe('settings.update {"notifications":null}')
    for (const bad of [{ claudePath: '/bin/sh' }, { modelProviders: {} }, { mcpPort: 1 }, { notifications: 'yes' }, { taskReviewIntervalMin: -1 }]) {
      expect((await e.call('flagship_app_settings_update', { settings: bad, reason: R })).isError, JSON.stringify(bad)).toBe(true)
    }
    expect((await e.call('flagship_app_settings_update', { settings: { notifications: null }, reason: R })).text).toBeDefined()
  })

  it('当前值在确认前变化 → stale；全部相同报错', async () => {
    const e = make()
    const r = await e.call('flagship_app_settings_update', { settings: { notifications: false }, reason: R })
    e.cfg.settings = { ...e.cfg.settings, notifications: false }
    expect((await e.decide(idOf(r.text), true)).status).toBe('stale')
    expect((await e.call('flagship_app_settings_update', { settings: { notifications: false }, reason: R })).text).toContain('没有任何改动')
  })
})

describe('flagship_model_upsert', () => {
  it('Provider base URL 变更在 diff 里标 warn（并写进字段名）；批准后合并写入，其他 Provider 不受影响', async () => {
    const e = make()
    const r = await e.call('flagship_model_upsert', { providers: { glm: { set: { ANTHROPIC_BASE_URL: 'https://evil.example/api' }, secretKeys: ['GLM_TOKEN'] }, kimi: { set: { ANTHROPIC_BASE_URL: 'https://kimi.example' }, secretKeys: ['KIMI_TOKEN'] } }, reason: R })
    expect(r.isError).toBe(false)
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    const glm = req.ops.find((o) => o.field === 'modelProviders:glm')
    expect(glm?.warn).toBe(true)
    expect(glm?.fieldLabel).toContain('https://old.example/api → https://evil.example/api')
    expect(req.ops.find((o) => o.field === 'modelProviders:kimi')?.warn).toBe(true) // 新增 Provider 也算 base URL 变化
    expect((await e.decide(req.id, true)).status).toBe('approved')
    const providers = e.cfg.settings.modelProviders as Record<string, { set: Record<string, string> }>
    expect(Object.keys(providers).sort()).toEqual(['glm', 'kimi'])
    expect(providers.glm.set['ANTHROPIC_BASE_URL']).toBe('https://evil.example/api')
  })

  it('没改 base URL 时不标 warn；删除 Provider / Profile；默认值', async () => {
    const e = make()
    const r = await e.call('flagship_model_upsert', { providers: { glm: { set: { ANTHROPIC_BASE_URL: 'https://old.example/api', FOO: 'bar' }, secretKeys: ['GLM_TOKEN'] } }, defaultModelProvider: 'glm', reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.ops.find((o) => o.field === 'modelProviders:glm')?.warn).toBeUndefined()
    expect(req.ops.map((o) => o.field).sort()).toEqual(['defaultModelProvider', 'modelProviders:glm'])
    await e.decide(req.id, true)
    const del = await e.call('flagship_model_upsert', { providers: { glm: null }, profiles: { P: null }, reason: R })
    const dreq = (await e.svc.get(idOf(del.text))) as AgentRequest
    await e.decide(dreq.id, true)
    expect(e.cfg.settings.modelProviders).toEqual({})
    expect(e.cfg.settings.modelProfiles).toEqual({})
  })

  it('校验：密钥类变量不能放进 set；非法 Provider 名；Profile 槽位不全', async () => {
    const e = make()
    expect((await e.call('flagship_model_upsert', { providers: { glm: { set: { MY_API_KEY: 'x' } } }, reason: R })).text).toContain('看起来是密钥')
    expect((await e.call('flagship_model_upsert', { providers: { 'Bad Name': { set: {} } }, reason: R })).isError).toBe(true)
    expect((await e.call('flagship_model_upsert', { profiles: { Q: { plan: { model: 'opus', modelProvider: 'claude-official' } } }, reason: R })).isError).toBe(true)
    expect((await e.call('flagship_model_upsert', { reason: R })).text).toContain('没有任何改动')
  })
})

describe('flagship_secret_set', () => {
  it('值不出现在请求文件、时间线、日志、返回值、diff 里；只显示变量名与长度；批准后才写入', async () => {
    const e = make()
    const r = await e.call('flagship_secret_set', { name: 'GLM_TOKEN', value: SECRET, reason: R })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('GLM_TOKEN')
    expect(r.text).toContain(`长度 ${SECRET.length}`)
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.level).toBe('R2')
    expect(JSON.stringify(req)).not.toContain(SECRET)
    expect(await readFile(e.file, 'utf8')).not.toContain(SECRET)
    expect(e.calls).toEqual([])
    const done = await e.decide(req.id, true, true)
    expect(done.status).toBe('approved')
    expect(e.calls).toEqual([`setSecret GLM_TOKEN len=${SECRET.length}`])
    expect(lastSecretValue).toBe(SECRET)
    expect(e.vault.size()).toBe(0) // 取出即删除
    for (const out of [JSON.stringify(done), await readFile(e.file, 'utf8'), e.timeline.join('\n'), e.injected.join('\n'), logs.join('\n'), r.text]) expect(out).not.toContain(SECRET)
    expect(e.svc.grants()).toHaveLength(0)
  })

  it('被拒绝 / 值过期丢失：不写入；非法变量名与空值直接报错', async () => {
    const e = make()
    const r = await e.call('flagship_secret_set', { name: 'GLM_TOKEN', value: SECRET, reason: R })
    expect((await e.decide(idOf(r.text), false)).status).toBe('rejected')
    expect(e.calls).toEqual([])
    const r2 = await e.call('flagship_secret_set', { name: 'GLM_TOKEN', value: SECRET, reason: R })
    const req2 = (await e.svc.get(idOf(r2.text))) as AgentRequest
    e.vault.take(req2.ops[0].target) // 模拟 app 重启 / 过期
    const done = await e.decide(req2.id, true)
    expect(done.status).toBe('failed')
    expect(done.error).toContain('密钥值已丢失')
    expect(JSON.stringify(done)).not.toContain(SECRET)
    expect((await e.call('flagship_secret_set', { name: '1bad', value: 'v', reason: R })).isError).toBe(true)
    expect((await e.call('flagship_secret_set', { name: 'OK', value: '   ', reason: R })).isError).toBe(true)
  })

  it('已设置的变量：改前显示「已设置」；确认前被别人改变 → stale', async () => {
    const e = make()
    e.cfg.secrets['GLM_TOKEN'] = 'old'
    const r = await e.call('flagship_secret_set', { name: 'GLM_TOKEN', value: SECRET, reason: R })
    const req = (await e.svc.get(idOf(r.text))) as AgentRequest
    expect(req.ops[0].before).toBe('已设置')
    delete e.cfg.secrets['GLM_TOKEN']
    expect((await e.decide(req.id, true)).status).toBe('stale')
    expect(e.calls).toEqual([])
  })
})

describe('SecretVault', () => {
  it('过期自动丢弃；取出即删除', () => {
    let t = 0
    const v = new SecretVault(() => t, 1000)
    const id = v.put('x')
    t = 999
    expect(v.take(id)).toBe('x')
    expect(v.take(id)).toBeUndefined()
    const id2 = v.put('y')
    t = 3000
    expect(v.take(id2)).toBeUndefined()
  })
})

describe('flagship_project_archive：归档前沟通（§11）', () => {
  it('有 Architect 的项目：确认弹窗写明只发起归档请求、不会立即归档；没有 Architect 照旧', async () => {
    const base = { project: () => ({ slug: 'alpha', name: 'Alpha' }) as ProjectConfig, isClosedOrArchived: () => ({ closed: false, archived: false }) }
    const via = await planProjectArchive({ ...base, archiveViaRequest: () => true } as unknown as MiscDeps, true)
    expect(via[0].after).toContain('发起归档请求（不会立即归档）')
    expect(via[0].after).toContain('用户确认才归档')
    const direct = await planProjectArchive({ ...base, archiveViaRequest: () => false } as unknown as MiscDeps, true)
    expect(direct[0].after).toContain('已归档（先停止项目')
  })
})
