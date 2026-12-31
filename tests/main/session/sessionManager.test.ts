import { classifyEvent } from '../../../src/main/notifier'
import { eventAction } from '../../../src/shared/eventAction'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sessionSettingsDir, sessionSettingsPath } from '../../../src/main/session/settingsFile'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeCli } from '../../../src/main/session/claudeCli'
import { BUILTIN_PROFILES, configureProfiles, type StartSpec } from '../../../src/main/session/modelProvider'
import type { AgentsFeed, AgentsResult } from '../../../src/main/session/agentsPoller'
import { SessionManager, type SessionManagerDeps } from '../../../src/main/session/sessionManager'
import { EventLog } from '../../../src/main/store/eventLog'
import { resolveAppPaths } from '../../../src/main/paths'
import { isRoutineSessionEvent } from '../../../src/shared/routineEvent'
import type { AgentListEntry, ProjectConfig } from '../../../src/shared/types'
import { waitFor } from '../../helpers/waitFor'

const project: ProjectConfig = {
  slug: 'flagship',
  name: 'Flagship',
  repoPath: '/repo',
  mainBranch: 'main',
  goal: 'g',
  worktreeRoot: '/wt',
  sessions: [
    { role: 'triage', model: 'sonnet', cwd: 'repo', modelProvider: 'claude-official' },
    { role: 'architect', model: 'opus', cwd: 'repo', modelProvider: 'claude-official' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'reviewer', model: 'opus', cwd: 'integration', modelProvider: 'claude-official' }
  ]
}

let tmp: string
let alive: AgentListEntry[]
let listError: Error | undefined
let starts: StartSpec[]
let startError: Error | undefined
let stops: string[]
let cli: ClaudeCli
let events: EventLog
let paths: ReturnType<typeof resolveAppPaths>
let trusted: string[]
let worktrees: string[]
let trustError: ((dir: string) => Error | undefined) | undefined

function entry(name: string, extra: Partial<AgentListEntry> = {}): AgentListEntry {
  return { id: `bg-${name}`, sessionId: `sid-${name}`, name, cwd: '/x', kind: 'background', pid: 1, status: 'idle', ...extra }
}

/** 本用例创建的全部 SessionManager：afterEach 里先收尾再删临时目录（TK-205） */
let managers: SessionManager[] = []

function make(extra: Partial<SessionManagerDeps> = {}): SessionManager {
  const m = makeRaw(extra)
  managers.push(m)
  return m
}

function makeRaw(extra: Partial<SessionManagerDeps> = {}): SessionManager {
  return new SessionManager({
    cli,
    events,
    paths,
    project,
    writeMcpConfig: async (name, token) => `/mcp/${name}-${token.slice(0, 4)}.json`,
    promptFileFor: (r) => `/prompts/${r}.md`,
    initialPromptFor: (r, o) => (o.resumed ? `resume ${r}` : `hello ${r}`),
    pollMs: 1000,
    git: {
      resolveSessionCwd: async (_cfg, s) =>
        s.cwd === 'repo' ? { dir: '/repo' } : { dir: `/wt/${s.role}`, branch: `b/${s.role}`, createFrom: 'main' },
      ensureWorktree: async (_repo, dir) => {
        worktrees.push(dir)
        return 'created'
      }
    },
    ensureTrusted: async (dir) => {
      const err = trustError?.(dir)
      if (err) throw err
      trusted.push(dir)
    },
    // 默认 worker-1 名下有进行中任务（worker 无任务时按需拉起、对账不启动，D-40 / TK-245；用例要覆盖时传 hasActiveTasks）
    hasActiveTasks: async (name) => name === 'flagship-worker-1',
    ...extra
  })
}

async function seedRecords(...names: string[]): Promise<void> {
  await mkdir(paths.projectDir('flagship'), { recursive: true })
  const rec: Record<string, { cwd: string; token: string }> = {}
  for (const n of names) rec[n] = { cwd: '/repo', token: 't' }
  await writeFile(join(paths.projectDir('flagship'), 'sessions.json'), JSON.stringify(rec))
}

const sessionsFile = (): string => join(paths.projectDir('flagship'), 'sessions.json')

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'sessmgr-'))
  paths = resolveAppPaths({ appDataDir: tmp, isPackaged: true })
  events = new EventLog(paths.projectDir('flagship'))
  alive = []
  listError = undefined
  starts = []
  startError = undefined
  stops = []
  trusted = []
  worktrees = []
  trustError = undefined
  cli = {
    start: async (spec) => {
      if (startError) throw startError
      starts.push(spec)
      return { bgId: `bg-${spec.name}` }
    },
    stop: async (id) => {
      stops.push(id)
    },
    listAlive: async () => {
      if (listError) throw listError
      return alive
    }
  }
})
afterEach(async () => {
  vi.useRealTimers()
  // 先停轮询、等后台写（轮询处理 / fire-and-forget 的事件写入）落盘，再删目录；否则与异步写竞争报 ENOTEMPTY
  for (const m of managers) m.stopPolling()
  await Promise.all(managers.map((m) => m.whenIdle()))
  managers = []
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
})

describe('SessionManager', () => {
  it('reconcile does not start sessions that are alive', async () => {
    alive = [entry('flagship-triage')]
    const m = make()
    await m.reconcile()
    expect(starts.map((s) => s.name).sort()).toEqual([
      'flagship-architect',
      'flagship-reviewer',
      'flagship-worker-1'
    ])
    const triage = m.list().find((s) => s.role === 'triage')
    expect(triage).toMatchObject({ bgId: 'bg-flagship-triage', sessionId: 'sid-flagship-triage', status: 'idle' })
  })

  it('reconcile resumes with saved sessionId', async () => {
    const m0 = make()
    await m0.reconcile() // creates records with tokens
    const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, Record<string, string>>
    saved['flagship-architect'].sessionId = 'old-sid'
    await writeFile(sessionsFile(), JSON.stringify(saved))
    starts = []
    await make().reconcile()
    const arch = starts.find((s) => s.name === 'flagship-architect')
    expect(arch?.resumeSessionId).toBe('old-sid')
    expect(starts.find((s) => s.name === 'flagship-triage')?.resumeSessionId).toBeUndefined()
  })

  it('generates a token on first start, persists and reuses it', async () => {
    const m = make()
    await m.start('triage')
    const tok = m.tokenFor('flagship-triage')
    expect(tok).toMatch(/^[0-9a-f]{64}$/)
    const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { token: string; bgId: string; cwd: string }>
    expect(saved['flagship-triage']).toMatchObject({ token: tok, bgId: 'bg-flagship-triage', cwd: '/repo' })
    const m2 = make()
    expect(m2.tokenFor('flagship-triage')).toBeUndefined()
    await m2.start('triage')
    expect(m2.tokenFor('flagship-triage')).toBe(tok)
  })

  it('sessions.json (contains MCP tokens) is written with mode 0600', async () => {
    await make().start('triage')
    expect((await stat(sessionsFile())).mode & 0o777).toBe(0o600)
  })

  it('removeSession (worker deleted in the UI) also rewrites sessions.json with mode 0600', async () => {
    const m = make()
    await m.start('triage')
    await m.start('worker-1')
    await chmod(sessionsFile(), 0o644)
    await m.removeSession('worker-1')
    expect((await stat(sessionsFile())).mode & 0o777).toBe(0o600)
  })

  it('removeSession 同时删掉这个会话带密钥的设置文件，别的会话的保留', async () => {
    const m = make()
    await m.start('triage')
    await m.start('worker-1')
    const dir = sessionSettingsDir(paths.dataDir)
    await mkdir(dir, { recursive: true })
    const [gone, kept] = [sessionSettingsPath(dir, starts[1].name), sessionSettingsPath(dir, starts[0].name)]
    await writeFile(gone, '{}')
    await writeFile(kept, '{}')
    await m.removeSession('worker-1')
    await expect(stat(gone)).rejects.toThrow()
    expect((await stat(kept)).isFile()).toBe(true)
  })

  it('trusts repo for repo cwd and ensures worktree + trust for worktree cwd', async () => {
    const m = make()
    await m.start('triage')
    await m.start('worker-1')
    expect(worktrees).toEqual(['/wt/worker-1'])
    expect(trusted).toEqual(['/repo', '/wt/worker-1'])
    expect(starts[1].cwd).toBe('/wt/worker-1')
  })

  it('worktree 初始化：新建时执行；失败不阻止会话启动，标记 setupError 并写 error 事件；重跑成功后清除', async () => {
    const results: Array<{ ok: boolean }> = [{ ok: false }, { ok: true }]
    const runs: string[] = []
    const setup = {
      ensure: async (_git: unknown, _cfg: unknown, s: { role: string }, r: { dir: string }) => {
        worktrees.push(r.dir)
        const out = { created: true, setup: { ok: false as const, logFile: '/l.log', error: '退出码 1', timedOut: false } }
        runs.push(s.role)
        return out
      },
      run: async (_cfg: unknown, s: { role: string }) => {
        runs.push(`rerun:${s.role}`)
        const r = results.shift() ?? { ok: true }
        return r.ok ? { ok: true as const, logFile: '/l2.log' } : { ok: false as const, logFile: '/l2.log', error: 'x', timedOut: false }
      }
    } as unknown as SessionManagerDeps['setup']
    let created = 0
    const m = make({ setup, onWorktreeCreated: () => created++, project: { ...project, worktreeSetup: { command: './b.sh' } } })
    await m.start('worker-1')
    // 新建了 worktree 会通知一次（补子仓库，TK-706）
    expect(created).toBe(1)
    // 会话照常启动
    expect(starts.map((s) => s.name)).toContain('flagship-worker-1')
    expect(m.list().find((s) => s.role === 'worker-1')).toMatchObject({ setupError: '退出码 1' })
    const errs = (await events.list()).filter((e) => e.kind === 'error')
    expect(errs.map((e) => e.text).join('\n')).toContain('worktree 初始化失败（worker-1）：退出码 1')
    expect(errs.at(-1)?.ref).toBe('flagship-worker-1')
    // 手动重跑：先失败后成功
    await expect(m.rerunSetup('worker-1')).resolves.toMatchObject({ ok: false })
    expect(m.list().find((s) => s.role === 'worker-1')?.setupError).toBe('x')
    await expect(m.rerunSetup('worker-1')).resolves.toMatchObject({ ok: true })
    expect(m.list().find((s) => s.role === 'worker-1')?.setupError).toBeUndefined()
    expect((await events.list()).some((e) => e.kind === 'worktree_setup')).toBe(true)
    expect(runs).toEqual(['worker-1', 'rerun:worker-1', 'rerun:worker-1'])
    await expect(m.rerunSetup('triage')).rejects.toThrow('没有 worktree')
  })

  it('followUserStatusLine：缺省 / false 时关闭后台会话状态栏，true 时跟随用户配置（每次启动时读取）（TK-83）', async () => {
    const m = make({})
    await m.reconcile()
    expect(starts.every((s) => s.followUserStatusLine === false)).toBe(true)
    starts.length = 0
    const m2 = make({ followUserStatusLine: () => true })
    await m2.reconcile()
    expect(starts.length).toBeGreaterThan(0)
    expect(starts.every((s) => s.followUserStatusLine === true)).toBe(true)
  })

  it('disabledPlugins：每次启动时读取并传给启动参数；未提供时不带（TK-143）', async () => {
    const m = make({})
    await m.reconcile()
    expect(starts.every((s) => s.disabledPlugins === undefined)).toBe(true)
    starts.length = 0
    const m2 = make({ disabledPlugins: () => ['foo@bar'] })
    await m2.reconcile()
    expect(starts.length).toBeGreaterThan(0)
    expect(starts.every((s) => s.disabledPlugins?.[0] === 'foo@bar')).toBe(true)
  })

  it('passes the fixed session env (PATH/LANG/proxy) to every start spec', async () => {
    const sessionEnv = { PATH: '/volta/bin:/usr/bin', LANG: 'zh_CN.UTF-8' }
    const m = make({ sessionEnv })
    await m.reconcile()
    expect(starts).toHaveLength(4)
    for (const s of starts) expect(s.sessionEnv).toEqual(sessionEnv)
  })

  it('hello self-check ignores injected session env keys (only profile keys count)', () => {
    const m = make({ sessionEnv: { PATH: '/x', LANG: 'C.UTF-8' } })
    const env: Record<string, 'set' | 'empty' | 'unset'> = { PATH: 'set', LANG: 'set' }
    for (const k of BUILTIN_PROFILES['claude-official'].clear) env[k] = 'unset'
    const r = m.recordHello('flagship-triage', { model: 'm', env })
    expect(r.ok).toBe(true)
    expect(r.mismatches).toEqual([])
  })

  describe('TK-325：绑定 Profile 槽位的会话以解析后的有效配置为准', () => {
    const slotSpec = { model: 'sonnet', modelProvider: 'claude-official' }
    const profiles = { 'Claude Official': { plan: slotSpec, triage: slotSpec, reviewer: slotSpec, 'worker-high': slotSpec, 'worker-middle': slotSpec, 'worker-low': slotSpec } }
    /** 原始字段是建会话时留下的 glm，槽位解析为 claude-official / sonnet */
    const stale = { ...project, modelProfile: 'Claude Official', sessions: [{ role: 'triage', model: 'glm-5.3-flash[1m]', cwd: 'repo' as const, modelProvider: 'glm', profileSlot: 'triage' as const }] }
    const resolving = { modelProfiles: () => profiles, project: stale }

    it('按 claude-official 上报的 env 不产生 session_env_mismatch（不再用原始 glm 的 setKeys 比对）', async () => {
      const m = make(resolving)
      const env: Record<string, 'set' | 'empty' | 'unset'> = {}
      for (const k of BUILTIN_PROFILES['claude-official'].clear) env[k] = 'unset'
      const r = m.recordHello('flagship-triage', { model: 'claude-sonnet-5-5', env })
      expect(r).toMatchObject({ ok: true, mismatches: [], missing: [] })
      expect((await events.list()).filter((e) => e.kind === 'session_env_mismatch')).toHaveLength(0)
    })

    it('回归：解析结果是 glm 而 env 没设置时仍然报警', async () => {
      const glmSpec = { model: 'glm-5.3-flash[1m]', modelProvider: 'glm' }
      const glm = { 'Claude Official': { plan: glmSpec, triage: glmSpec, reviewer: glmSpec, 'worker-high': glmSpec, 'worker-middle': glmSpec, 'worker-low': glmSpec } }
      configureProfiles({ custom: { glm: { set: { ANTHROPIC_BASE_URL: 'https://glm.example' }, clear: [], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] } } })
      try {
        const m = make({ modelProfiles: () => glm, project: stale })
        const env: Record<string, 'set' | 'empty' | 'unset'> = {}
        for (const k of BUILTIN_PROFILES['claude-official'].clear) env[k] = 'unset'
        const r = m.recordHello('flagship-triage', { model: 'm', env })
        expect(r.mismatches).toEqual(expect.arrayContaining(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']))
        expect(r.ok).toBe(false)
      } finally {
        configureProfiles({ custom: {} })
      }
    })

    it('新建 SessionManager（模拟 app 重启）后 runtime.model 即为解析出的有效模型，有效 provider 同样按解析结果', () => {
      const m = make(resolving)
      expect(m.list().find((x) => x.role === 'triage')?.model).toBe('sonnet')
      expect(m.effectiveProviderOf('triage')).toBe('claude-official')
      expect(m.effectiveProviderOf('nope')).toBeUndefined()
    })
  })

  describe('有效 context 上限（TK-59）：启动注入会话设置 > 槽位（缺省 400k，0 不限）→ 与模型窗口取小', () => {
    const spec = (contextLimit?: number) => ({ model: 'sonnet', modelProvider: 'claude-official', ...(contextLimit === undefined ? {} : { contextLimit }) })
    const profiles = { P: { plan: spec(), triage: spec(), reviewer: spec(), 'worker-high': spec(), 'worker-middle': spec(), 'worker-low': spec() } }
    const sess = (extra: Partial<ProjectConfig['sessions'][number]> = {}): ProjectConfig => ({
      ...project,
      modelProfile: 'P',
      sessions: [{ role: 'triage', model: 'x', cwd: 'repo' as const, modelProvider: 'x', profileSlot: 'triage' as const, ...extra }]
    })

    it('槽位省略 contextLimit：注入缺省 400000；槽位写 600000：注入 600000', async () => {
      await make({ modelProfiles: () => profiles, project: sess() }).start('triage')
      expect(starts[0].contextLimit).toBe(400_000)
      starts = []
      const withLimit = { ...profiles, P: { ...profiles.P, triage: spec(600_000) } }
      await make({ modelProfiles: () => withLimit, project: sess() }).start('triage')
      expect(starts[0].contextLimit).toBe(600_000)
    })

    it('槽位写 0（不限）不注入；会话自己设了 contextLimit 以会话的为准', async () => {
      await make({ modelProfiles: () => ({ ...profiles, P: { ...profiles.P, triage: spec(0) } }), project: sess() }).start('triage')
      expect(starts[0].contextLimit).toBeUndefined()
      starts = []
      await make({ modelProfiles: () => ({ ...profiles, P: { ...profiles.P, triage: spec(600_000) } }), project: sess({ contextLimit: 200_000 }) }).start('triage')
      expect(starts[0].contextLimit).toBe(200_000)
    })

    it('写死模型且没设上限的会话不注入（同现状）；设了注入会话的', async () => {
      await make().start('triage') // 无 Profile 解析、无 contextLimit 配置
      expect(starts[0].contextLimit).toBeUndefined()
      starts = []
      await make({ project: sess({ profileSlot: undefined, model: 'opus', modelProvider: 'claude-official', contextLimit: 300_000 }) }).start('triage')
      expect(starts[0].contextLimit).toBe(300_000)
    })

    it('被模型窗口截断：小窗口模型上注入截到窗口的值', async () => {
      const windows = { ...profiles, P: { ...profiles.P, triage: { model: 'glm-5.3', modelProvider: 'claude-official' } } }
      await make({ modelProfiles: () => windows, project: sess() }).start('triage') // glm-5.3 非官方模型：默认窗口 200k，槽位 400k 被截断
      expect(starts[0].contextLimit).toBe(200_000)
    })
  })

  describe('TK-352：智能 Profile 未确认网络时的占位模型不能当作“配置”', () => {
    const spec = (model: string) => ({ model, modelProvider: 'claude-official' })
    const profiles = { 'Claude Official': { plan: spec('opus'), triage: spec('haiku'), reviewer: spec('sonnet'), 'worker-high': spec('opus'), 'worker-middle': spec('sonnet'), 'worker-low': spec('haiku') } }
    const smartProject = { ...project, modelProfile: '@default', sessions: [{ role: 'triage', model: 'glm-4.7', cwd: 'repo' as const, modelProvider: 'glm', profileSlot: 'triage' as const }] }
    const smartDefaults = (confirmed: Record<string, string>) => ({ profile: '智能 Profile', smart: { profiles: { '智能 Profile': { kind: 'smart' as const, gateways: [{ ip: '10.8.0.1', profile: 'Claude Official' }] } }, confirmed } })

    it('app 重启时尚未确认网络：占位 sonnet 不作期望值（configuredModelOf 为 undefined）；确认后 list() 与期望值都跟随解析出的 haiku', () => {
      let confirmed: Record<string, string> = {}
      const m = make({ modelProfiles: () => profiles, project: smartProject, modelDefaults: () => smartDefaults(confirmed) })
      // 未确认：占位的默认模型 sonnet 仍显示，但没有可比的期望值
      expect(m.list()[0].model).toBe('sonnet')
      expect(m.configuredModelOf('triage')).toBeUndefined()
      // 已确认（接管仍在运行的会话时不会再赋值 runtime.model，list() 必须自己跟随）
      confirmed = { '智能 Profile': 'Claude Official' }
      expect(m.list()[0].model).toBe('haiku')
      expect(m.configuredModelOf('triage')).toBe('haiku')
    })

    it('写死模型的会话按配置原样；角色不存在返回 undefined', () => {
      const m = make()
      expect(m.configuredModelOf('architect')).toBe('opus')
      expect(m.configuredModelOf('nope')).toBeUndefined()
    })
  })

  describe('TK-516：等待网络确认的休眠会话不因唤醒刷屏', () => {
    const spec = (model: string) => ({ model, modelProvider: 'claude-official' })
    const profiles = { 'Claude Official': { plan: spec('opus'), triage: spec('haiku'), reviewer: spec('sonnet'), 'worker-high': spec('opus'), 'worker-middle': spec('sonnet'), 'worker-low': spec('haiku') } }
    const smartProject = { ...project, modelProfile: '@default', sessions: [{ role: 'triage', model: 'glm-4.7', cwd: 'repo' as const, modelProvider: 'glm', profileSlot: 'triage' as const }] }
    let confirmed: Record<string, string> = {}
    const defaults = () => ({ profile: '智能 Profile', smart: { profiles: { '智能 Profile': { kind: 'smart' as const, gateways: [{ ip: '10.8.0.1', profile: 'Claude Official' }] } }, confirmed } })

    it('等待网络确认时连续唤醒 100 次：不写事件、不启动；确认后由 releaseNetworkHold 拉起', async () => {
      confirmed = {}
      const m = make({ modelProfiles: () => profiles, project: smartProject, modelDefaults: defaults })
      await m.reconcile() // app 启动对账：未确认网络的智能 Profile 挡下 triage，保持 dormant 并标记 networkHold
      expect(m.list().find((s) => s.role === 'triage')?.status).toBe('dormant')
      const before = (await events.list()).length
      for (let i = 0; i < 100; i++) await m.wake('triage')
      expect(starts).toHaveLength(0)
      expect((await events.list()).length).toBe(before)
      confirmed = { '智能 Profile': 'Claude Official' }
      expect(await m.releaseNetworkHold('triage')).toBe(true)
      expect(starts).toHaveLength(1)
      m.stopPolling()
    })
  })

  it('dev mode: worktree branch comes from AppPaths; shared integration dir is warned about', async () => {
    const devPaths = resolveAppPaths({ appDataDir: tmp, isPackaged: false })
    const devEvents = new EventLog(devPaths.projectDir('flagship'))
    const seen: (string | undefined)[] = []
    const m = make({
      paths: devPaths,
      events: devEvents,
      git: {
        resolveSessionCwd: async (cfg, s, opts) => {
          seen.push(opts?.worktreeBranch?.(s.role))
          // 主工作分支已检出在仓库本身（正式版也会用它）
          return s.cwd === 'worktree' ? { dir: `/wt/${s.role}`, branch: opts?.worktreeBranch?.(s.role) } : { dir: cfg.repoPath, branch: 'main' }
        },
        ensureWorktree: async () => 'reused'
      }
    })
    await m.start('worker-1')
    await m.start('reviewer')
    expect(seen).toContain('flagship-dev/worker-1')
    const warns = (await devEvents.list()).filter((e) => e.text.includes('共用主工作目录'))
    expect(warns).toHaveLength(1)
    expect(warns[0].ref).toBe('flagship-dev-reviewer')
  })

  it('prod mode does not warn about the integration dir', async () => {
    const m = make()
    await m.start('reviewer')
    expect((await events.list()).some((e) => e.text.includes('共用主工作目录'))).toBe(false)
  })

  it('start failure marks failed and logs error event', async () => {
    startError = new Error('boom stderr')
    const m = make()
    await m.start('triage')
    const s = m.list().find((x) => x.role === 'triage')
    expect(s).toMatchObject({ status: 'failed', error: 'boom stderr' })
    const evs = await events.list()
    expect(evs.some((e) => e.kind === 'error' && e.text.includes('boom stderr'))).toBe(true)
  })

  it('trust failure marks that session failed while others are still attempted', async () => {
    trustError = (dir) => (dir === '/wt/worker-1' ? new Error('未信任') : undefined)
    const m = make()
    await m.reconcile()
    expect(m.list().find((s) => s.role === 'worker-1')).toMatchObject({ status: 'failed', error: '未信任' })
    expect(starts.map((s) => s.name)).toContain('flagship-reviewer')
    expect(starts.map((s) => s.name)).not.toContain('flagship-worker-1')
    expect((await events.list()).some((e) => e.kind === 'error' && e.text.includes('未信任'))).toBe(true)
  })

  it('unknown Model Provider fails with a clear error', async () => {
    const m = make({ project: { ...project, sessions: [{ ...project.sessions[0], modelProvider: 'nope' }] } })
    await m.start('triage')
    const s = m.list()[0]
    expect(s.status).toBe('failed')
    expect(s.error).toContain('nope')
    expect(starts).toHaveLength(0)
  })

  it('hello mismatch marks session envOk=false and logs event', async () => {
    const m = make()
    const r = m.recordHello('flagship-triage', {
      model: 'm',
      env: { ANTHROPIC_BASE_URL: 'set', ANTHROPIC_API_KEY: 'empty', ANTHROPIC_MODEL: 'unset' }
    })
    expect(r.ok).toBe(false)
    expect(r.mismatches).toContain('ANTHROPIC_BASE_URL')
    expect(m.list().find((s) => s.role === 'triage')?.envOk).toBe(false)
    await waitFor(async () => {
      const evs = (await events.list()).filter((e) => e.kind === 'session_env_mismatch')
      expect(evs).toHaveLength(1)
      expect(evs[0].text).toContain('ANTHROPIC_BASE_URL')
      expect(evs[0].text).not.toMatch(/\bset\b/)
    })
  })

  it('hello with missing keys (stale check command): no mismatch event, envOk untouched, lists missing + expected', async () => {
    const m = make()
    const all = BUILTIN_PROFILES['claude-official'].clear
    const newKeys = ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'API_TIMEOUT_MS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']
    const env: Record<string, 'empty'> = {}
    for (const k of all) if (!newKeys.includes(k)) env[k] = 'empty'
    const r = m.recordHello('flagship-triage', { model: 'm', env })
    expect(r.ok).toBe(false)
    expect(r.mismatches).toEqual([])
    expect(r.missing).toEqual(newKeys)
    expect(r.expected).toEqual(expect.arrayContaining(all))
    expect(m.list().find((s) => s.role === 'triage')?.envOk).not.toBe(false)
    expect((await events.list()).filter((e) => e.kind === 'session_env_mismatch')).toHaveLength(0)
    // 补报齐之后通过
    for (const k of newKeys) env[k] = 'empty'
    expect(m.recordHello('flagship-triage', { model: 'm', env })).toMatchObject({ ok: true, missing: [] })
    expect(m.list().find((s) => s.role === 'triage')?.envOk).toBe(true)
  })

  it('hello with a wrong value on a newly added key still mismatches and logs', async () => {
    const m = make()
    const env: Record<string, 'empty' | 'set'> = {}
    for (const k of BUILTIN_PROFILES['claude-official'].clear) env[k] = 'empty'
    env.ANTHROPIC_DEFAULT_FABLE_MODEL = 'set'
    const r = m.recordHello('flagship-triage', { model: 'm', env })
    expect(r.ok).toBe(false)
    expect(r.mismatches).toEqual(['ANTHROPIC_DEFAULT_FABLE_MODEL'])
    await waitFor(async () => {
      expect((await events.list()).filter((e) => e.kind === 'session_env_mismatch')).toHaveLength(1)
    })
  })

  it('hello ok when all clear keys are empty/unset', () => {
    const m = make()
    const env: Record<string, 'empty'> = {}
    for (const k of [
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_SUBAGENT_MODEL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL',
      'ANTHROPIC_VERTEX_PROJECT_ID', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_BASE_URL',
      'ANTHROPIC_FOUNDRY_RESOURCE', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'API_TIMEOUT_MS',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'
    ]) env[k] = 'empty'
    expect(m.recordHello('flagship-triage', { model: 'm', env })).toMatchObject({ ok: true, mismatches: [], missing: [] })
    expect(m.list().find((s) => s.role === 'triage')?.envOk).toBe(true)
  })

  // 只伪造 setInterval/Date：文件 IO 与锁依赖真实 setTimeout，不能一起伪造。
  const fake = (): void => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  }
  const tick = (m: SessionManager): Promise<void> => {
    const done = new Promise<void>((resolve) => m.once('polled', resolve))
    vi.advanceTimersByTime(1000)
    return done
  }
  const statusOf = (m: SessionManager): string | undefined => m.list().find((s) => s.role === 'triage')?.status

  it('setAlert：会话异常与任务提示分开存放，都不改变会话状态（TK-100）', async () => {
    await seedRecords('flagship-triage')
    alive = [entry('flagship-triage', { status: 'busy' })]
    const m = make()
    await m.reconcile()
    const find = (): { status: string; alert?: string; taskAlert?: string } | undefined => m.list().find((s) => s.role === 'triage')
    const before = find()?.status
    m.setAlert('flagship-triage', '同时进行多个任务', 'task')
    m.setAlert('flagship-triage', '疑似卡住', 'session')
    expect(find()).toMatchObject({ status: before, taskAlert: '同时进行多个任务', alert: '疑似卡住' })
    m.setAlert('flagship-triage', undefined, 'task')
    expect(find()?.taskAlert).toBeUndefined()
    expect(find()?.alert).toBe('疑似卡住') // 清除任务提示不影响会话异常
    expect(find()?.status).toBe(before)
  })

  it('共享轮询（TK-81）：订阅 feed 的结果驱动状态；不再自己执行 listAlive；启停操作会 poke', async () => {
    await seedRecords('flagship-triage')
    let listener: ((r: AgentsResult) => Promise<void> | void) | undefined
    let pokes = 0
    let unsubscribed = 0
    const feed: AgentsFeed = {
      subscribe: (cb) => {
        listener = cb
        return () => void unsubscribed++
      },
      poke: () => void pokes++
    }
    alive = []
    const m = make({ feed })
    alive = [entry('flagship-triage', { status: 'busy' })]
    m.startPolling()
    m.startPolling() // 幂等
    const done = new Promise<void>((resolve) => m.once('polled', resolve))
    await listener?.({ ok: true, entries: alive })
    await done
    expect(statusOf(m)).toBe('busy')
    await listener?.({ ok: true, entries: [] })
    expect(statusOf(m)).toBe('offline')
    // 轮询失败只记错误，不改状态
    await listener?.({ ok: false, error: 'boom' })
    expect(statusOf(m)).toBe('offline')
    await m.stop('triage').catch(() => undefined)
    expect(pokes).toBeGreaterThan(0)
    m.stopPolling()
    expect(unsubscribed).toBe(1)
  })

  it('isTransient：有会话 starting 或启停在途时为 true，稳定后为 false（TK-81）', async () => {
    await seedRecords('flagship-triage')
    alive = [entry('flagship-triage', { status: 'idle' })]
    const m = make()
    expect(m.isTransient()).toBe(false)
    const p = m.stop('triage')
    expect(m.isTransient()).toBe(true)
    await p
    await new Promise((r) => setTimeout(r, 0))
    expect(m.isTransient()).toBe(false)
  })

  it('polling maps status, refreshes ids, and marks offline', async () => {
    await seedRecords('flagship-triage')
    fake()
    alive = [entry('flagship-triage', { status: 'busy' })]
    const m = make()
    m.startPolling()
    await tick(m)
    expect(statusOf(m)).toBe('busy')
    alive = [entry('flagship-triage', { status: 'waiting', sessionId: 'new-sid' })]
    await tick(m)
    expect(m.list().find((s) => s.role === 'triage')).toMatchObject({ status: 'waiting', sessionId: 'new-sid' })
    alive = [entry('flagship-triage', { status: 'idle', sessionId: 'new-sid' })]
    await tick(m)
    alive = []
    await tick(m)
    expect(statusOf(m)).toBe('offline')
    m.stopPolling()
    const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { sessionId?: string }>
    expect(saved['flagship-triage'].sessionId).toBe('new-sid')
    const texts = (await events.list()).filter((e) => e.kind === 'session_status').map((e) => e.text)
    expect(texts.some((t) => t.includes('offline'))).toBe(true)
  })

  describe('休眠：守护进程回收空闲会话（TK-125）', () => {
    const MIN = 60_000
    const idleThenGone = async (idleMin: number, last: 'idle' | 'busy' = 'idle', extra: Partial<SessionManagerDeps> = {}): Promise<SessionManager> => {
      await seedRecords('flagship-triage')
      fake()
      alive = [entry('flagship-triage', { status: 'idle' })]
      const m = make(extra)
      m.startPolling()
      await tick(m)
      expect(statusOf(m)).toBe('idle')
      if (last === 'busy') {
        alive = [entry('flagship-triage', { status: 'busy' })]
        await tick(m)
      }
      vi.setSystemTime(Date.now() + idleMin * MIN)
      alive = []
      await tick(m)
      return m
    }

    it('空闲满 50 分钟后消失 → dormant（不是 offline），保留 sessionId 以便恢复', async () => {
      const m = await idleThenGone(51)
      expect(statusOf(m)).toBe('dormant')
      expect(m.list().find((s) => s.role === 'triage')).toMatchObject({ bgId: undefined })
      const texts = (await events.list()).filter((e) => e.kind === 'session_status').map((e) => e.text)
      expect(texts.some((t) => t.includes('idle → dormant'))).toBe(true)
      // 之后继续轮询仍是 dormant，不会变 offline
      await tick(m)
      await tick(m)
      expect(statusOf(m)).toBe('dormant')
      m.stopPolling()
    })

    it('token 限额的强制休眠：不标为例行事件，主时间线照常显示（D-154）', async () => {
      await seedRecords('flagship-triage')
      fake()
      alive = [entry('flagship-triage', { status: 'busy' })]
      const m = make()
      m.startPolling()
      await tick(m)
      expect(await m.hibernate('triage', 'token 限额（官方 Claude 账号），22:00 后自动恢复', { force: true })).toBe(true)
      const e = (await events.list()).find((x) => x.text.includes('token 限额'))
      expect(e).toBeDefined()
      expect(e?.routine).toBe(false)
      expect(e && isRoutineSessionEvent(e)).toBe(false)
      m.stopPolling()
    })

    it('空闲不足 50 分钟就消失（崩溃 / 外部停止）→ offline；忙碌中消失 → offline', async () => {
      const a = await idleThenGone(10)
      expect(statusOf(a)).toBe('offline')
      a.stopPolling()
      vi.useRealTimers()
      const b = await idleThenGone(120, 'busy')
      expect(statusOf(b)).toBe('offline')
      b.stopPolling()
    })

    describe('日志识别守护进程回收（TK-165）', () => {
      const retireLine = (agoMs: number, rest: string): string => `[${new Date(Date.now() - agoMs).toISOString()}] [bg] bg retire sid-flag: ${rest}`
      const statusTexts = async (): Promise<string[]> => (await events.list()).filter((e) => e.kind === 'session_status').map((e) => e.text)

      it('空闲仅 8 分钟但日志有 [low memory] retire 行 → dormant，时间线记一条说明（不是 error）', async () => {
        const m = await idleThenGone(8, 'idle', { readDaemonLog: async () => retireLine(5_000, 'idle-prompt, idle 8m [low memory]') })
        expect(statusOf(m)).toBe('dormant')
        expect((await statusTexts()).some((t) => t.includes('因内存不足被守护进程回收') && t.includes('有活时自动唤醒'))).toBe(true)
        expect((await events.list()).some((e) => e.kind === 'error')).toBe(false)
        m.stopPolling()
      })

      it('没有 retire 行、空闲不足 50 分钟 → offline；只有很早以前的 retire 行、别的会话的行 → 不匹配', async () => {
        const noLine = await idleThenGone(10, 'idle', { readDaemonLog: async () => '[2026-01-01T00:00:00.000Z] [bg] bg spare spawned host pid=1' })
        expect(statusOf(noLine)).toBe('offline')
        noLine.stopPolling()
        vi.useRealTimers()
        const old = await idleThenGone(10, 'idle', { readDaemonLog: async () => retireLine(60 * MIN, 'settled, idle 41m [low memory]') })
        expect(statusOf(old)).toBe('offline')
        old.stopPolling()
        vi.useRealTimers()
        const other = await idleThenGone(10, 'idle', { readDaemonLog: async () => retireLine(1_000, 'x').replace('sid-flag', 'deadbeef') })
        expect(statusOf(other)).toBe('offline')
        other.stopPolling()
      })

      it('读日志失败 / 读不到 → 回退到空闲时长判断', async () => {
        const failing = await idleThenGone(10, 'idle', { readDaemonLog: async () => Promise.reject(new Error('EACCES')) })
        expect(statusOf(failing)).toBe('offline')
        failing.stopPolling()
        vi.useRealTimers()
        const missing = await idleThenGone(51, 'idle', { readDaemonLog: async () => undefined })
        expect(statusOf(missing)).toBe('dormant') // 空闲满 50 分钟仍按原规则
        missing.stopPolling()
      })

      it('忙碌中被回收（日志有 retire 行）也记 dormant，没有 retire 行的忙碌消失仍是 offline（崩溃）', async () => {
        const retired = await idleThenGone(1, 'busy', { readDaemonLog: async () => retireLine(1_000, 'settled, idle 1m [low memory]') })
        expect(statusOf(retired)).toBe('dormant')
        retired.stopPolling()
        vi.useRealTimers()
        const crashed = await idleThenGone(1, 'busy', { readDaemonLog: async () => '' })
        expect(statusOf(crashed)).toBe('offline')
        crashed.stopPolling()
      })
    })

    it('界面手动停止 → offline（即便空闲了很久）', async () => {
      await seedRecords('flagship-triage')
      fake()
      alive = [entry('flagship-triage', { status: 'idle' })]
      const m = make()
      m.startPolling()
      await tick(m)
      vi.setSystemTime(Date.now() + 90 * MIN)
      await m.stop('triage')
      alive = []
      await tick(m)
      expect(statusOf(m)).toBe('offline')
      m.stopPolling()
    })

    it('wake：休眠的 triage 以新会话启动（TK-129：triage 不恢复对话历史）；非休眠为 no-op', async () => {
      const m = await idleThenGone(60)
      expect(statusOf(m)).toBe('dormant')
      await m.wake('triage')
      expect(starts).toHaveLength(1)
      expect(starts[0].resumeSessionId).toBeUndefined()
      expect(statusOf(m)).toBe('starting')
      const texts = (await events.list()).map((e) => e.text)
      expect(texts.some((t) => t.includes('自动唤醒'))).toBe(true)
      await m.wake('triage') // 已不是休眠：不会再启动
      expect(starts).toHaveLength(1)
      m.stopPolling()
    })

    it('TK-516：启动仍被挡（状态仍是休眠）时，60 秒内同一会话只写一条唤醒事件，超过 60 秒再写', async () => {
      const m = await idleThenGone(60)
      expect(statusOf(m)).toBe('dormant')
      const doStart = vi.spyOn(m as unknown as { doStart: (role: string, force: boolean) => Promise<void> }, 'doStart').mockResolvedValue(undefined)
      const wakeEvents = async (): Promise<number> => (await events.list()).filter((e) => e.text.includes('自动唤醒')).length
      await m.wake('triage')
      await m.wake('triage')
      await m.wake('triage')
      expect(await wakeEvents()).toBe(1)
      expect(doStart).toHaveBeenCalledTimes(3) // 启动仍照常尝试，只是事件节流
      vi.setSystemTime(Date.now() + 61_000)
      await m.wake('triage')
      expect(await wakeEvents()).toBe(2)
      m.stopPolling()
    })

    it('主动休眠（TK-133）：只处理 idle；停止后标记 dormant、不翻成 offline，之后可 wake', async () => {
      await seedRecords('flagship-triage')
      fake()
      alive = [entry('flagship-triage', { status: 'idle' })]
      const m = make()
      m.startPolling()
      await tick(m)
      alive = [entry('flagship-triage', { status: 'busy' })]
      await tick(m)
      expect(await m.hibernate('triage', '项目空闲自动休眠')).toBe(false) // 忙碌：不休眠
      expect(stops).toEqual([])
      alive = [entry('flagship-triage', { status: 'idle' })]
      await tick(m)
      expect(await m.hibernate('triage', '项目空闲自动休眠')).toBe(true)
      expect(stops).toEqual(['bg-flagship-triage'])
      expect(statusOf(m)).toBe('dormant')
      alive = [] // 停止后守护进程里没有它了：保持 dormant，不变 offline
      await tick(m)
      await tick(m)
      expect(statusOf(m)).toBe('dormant')
      const texts = (await events.list()).filter((e) => e.kind === 'session_status').map((e) => e.text)
      expect(texts.some((t) => t.includes('休眠：项目空闲自动休眠'))).toBe(true)
      expect((await events.list()).find((e) => e.text.includes('休眠：项目空闲自动休眠'))?.routine).toBe(true)
      await m.wake('triage')
      expect(statusOf(m)).toBe('starting')
      m.stopPolling()
    })

    it('休眠 / 手动停止的状态写入 sessions.json；成功启动后清除（TK-227）', async () => {
      await seedRecords('flagship-triage', 'flagship-worker-1')
      fake()
      alive = [entry('flagship-triage', { status: 'idle' })]
      const m = make()
      m.startPolling()
      await tick(m)
      expect(await m.hibernate('triage', '项目空闲自动休眠')).toBe(true)
      const rest = async (): Promise<Record<string, { restState?: string }>> => JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { restState?: string }>
      expect((await rest())['flagship-triage']?.restState).toBe('dormant')
      await m.stop('worker-1', { persistStopped: true })
      expect((await rest())['flagship-worker-1']?.restState).toBe('stopped')
      await m.stop('reviewer') // 不带 persistStopped（关闭项目 / 退出）：不记
      await m.wake('triage')
      expect((await rest())['flagship-triage']?.restState).toBeUndefined()
      m.stopPolling()
    })

    it('唤醒失败：状态 failed 并记 error 事件', async () => {
      const m = await idleThenGone(60)
      startError = new Error('boom')
      await m.wake('triage')
      expect(statusOf(m)).toBe('failed')
      expect((await events.list()).some((e) => e.kind === 'error' && e.text.includes('启动失败'))).toBe(true)
      m.stopPolling()
    })
  })

  describe('启动对账（TK-227）', () => {
    const seed = async (rec: Record<string, { restState?: 'dormant' | 'stopped' }>): Promise<void> => {
      await mkdir(paths.projectDir('flagship'), { recursive: true })
      await writeFile(sessionsFile(), JSON.stringify(Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, { cwd: '/repo', token: 't', ...v }]))))
    }
    const startedNames = (): string[] => starts.map((x) => x.name).sort()

    it('dormant 会话不被启动（保持休眠）；手动停止的保持停止并上报；其余照常拉起', async () => {
      await seed({ 'flagship-architect': { restState: 'dormant' }, 'flagship-reviewer': { restState: 'stopped' }, 'flagship-triage': {}, 'flagship-worker-1': {} })
      const m = make()
      await m.reconcile()
      expect(startedNames()).toEqual(['flagship-triage', 'flagship-worker-1'])
      expect(m.list().find((s) => s.role === 'architect')?.status).toBe('dormant')
      expect(m.list().find((s) => s.role === 'reviewer')?.status).toBe('offline')
      expect(m.keptStopped()).toEqual(['flagship-reviewer'])
    })

    it('名下有进行中任务的休眠会话被拉起；存活的休眠 / 停止记录会话被关联并清除标记', async () => {
      await seed({ 'flagship-worker-1': { restState: 'dormant' }, 'flagship-architect': { restState: 'dormant' }, 'flagship-reviewer': { restState: 'stopped' } })
      alive = [entry('flagship-reviewer')]
      const m = make({ hasActiveTasks: async (name) => name === 'flagship-worker-1' })
      await m.reconcile()
      expect(startedNames()).toContain('flagship-worker-1')
      expect(startedNames()).not.toContain('flagship-architect')
      expect(startedNames()).not.toContain('flagship-reviewer') // 已存活：关联，不启动
      expect(m.list().find((s) => s.role === 'reviewer')?.status).toBe('idle')
      const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { restState?: string }>
      expect(saved['flagship-reviewer']?.restState).toBeUndefined()
      expect(saved['flagship-architect']?.restState).toBe('dormant') // 仍休眠
    })

    it('worker 按需拉起（D-40，TK-245）：没有进行中任务的 worker 一律保持休眠（含没有记录 / 记录为空的），有进行中任务的照常拉起', async () => {
      await seed({ 'flagship-triage': {}, 'flagship-worker-1': {} })
      const m = make({ hasActiveTasks: async () => false })
      await m.reconcile()
      expect(startedNames()).not.toContain('flagship-worker-1')
      expect(m.list().find((s) => s.role === 'worker-1')?.status).toBe('dormant')
      expect(startedNames()).toContain('flagship-triage') // 非 worker 的 infra 会话照常拉起
      starts.length = 0
      const m2 = make({ hasActiveTasks: async (name) => name === 'flagship-worker-1' })
      await m2.reconcile()
      expect(startedNames()).toContain('flagship-worker-1')
    })

    it('reconcileStaged 不等待拉起完成：返回时在线会话已确认，starting 完成后会话才起来', async () => {
      await seed({ 'flagship-worker-1': {}, 'flagship-triage': {} })
      alive = [entry('flagship-triage')]
      let release: () => void = () => undefined
      const gate = new Promise<void>((r) => {
        release = r
      })
      const origStart = cli.start
      cli.start = async (spec) => {
        await gate
        return origStart(spec)
      }
      const spans: string[] = []
      const m = make({ startup: { mark: () => undefined, span: (label) => void spans.push(label) } })
      const { starting } = await m.reconcileStaged()
      expect(m.list().find((s) => s.role === 'triage')?.status).toBe('idle') // 在线会话已确认
      expect(starts).toEqual([]) // 需要拉起的还没启动
      release()
      await starting
      expect(startedNames()).toContain('flagship-worker-1')
      expect(spans.some((l) => l.includes('flagship-worker-1'))).toBe(true)
    })

    it('启动失败的会话照常 failed（不抛出）', async () => {
      await seed({ 'flagship-worker-1': {} })
      startError = new Error('boom')
      const m = make()
      await m.reconcile()
      expect(m.list().find((s) => s.role === 'worker-1')?.status).toBe('failed')
    })
  })

  describe('新会话重启（TK-129）', () => {
    const seedWithSession = async (): Promise<void> => {
      await mkdir(paths.projectDir('flagship'), { recursive: true })
      await writeFile(
        sessionsFile(),
        JSON.stringify({
          'flagship-triage': { cwd: '/repo', token: 't', sessionId: 'old-triage', history: [{ sessionId: 'old-triage', from: '2026-11-13T00:00:00.000Z' }] },
          'flagship-worker-1': { cwd: '/wt/worker-1', token: 't', sessionId: 'old-worker' }
        })
      )
    }

    it('triage 的重启不带 --resume（也不沿用旧 sessionId）；其他角色的普通重启仍恢复', async () => {
      await seedWithSession()
      const m = make()
      await m.restart('triage')
      await m.restart('worker-1')
      const triage = starts.find((x) => x.name === 'flagship-triage')
      const worker = starts.find((x) => x.name === 'flagship-worker-1')
      expect(triage?.resumeSessionId).toBeUndefined()
      expect(triage?.initialPrompt).toBe('hello triage')
      expect(worker?.resumeSessionId).toBe('old-worker')
      expect(worker?.initialPrompt).toBe('resume worker-1')
      const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { sessionId?: string; history?: unknown[] }>
      expect(saved['flagship-triage'].sessionId).toBeUndefined()
      expect(saved['flagship-triage'].history).toHaveLength(1) // 成本统计用的历史保留
      expect(saved['flagship-worker-1'].sessionId).toBe('old-worker')
    })

    it('Monitor 的任何启动都是新会话（D-82 q2）；自检只在首次启动与模型 / Model Provider 变化后的第一次（D-82 q1）', async () => {
      const monitorProject: ProjectConfig = { ...project, sessions: [...project.sessions, { role: 'm-1', kind: 'monitor', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }] }
      await mkdir(paths.projectDir('flagship'), { recursive: true })
      await writeFile(sessionsFile(), JSON.stringify({ 'flagship-m-1': { cwd: '/wt/m-1', token: 't', sessionId: 'old-m' } }))
      const prompts: Array<{ monitor?: boolean; selfCheck?: boolean; resumed: boolean }> = []
      const m = make({ project: monitorProject, initialPromptFor: (_r, o) => (prompts.push(o), 'x') })
      await m.restart('m-1') // 首次启动：没有自检记录 → 要自检；虽有旧 sessionId 也不 --resume
      expect(starts.at(-1)?.resumeSessionId).toBeUndefined()
      expect(prompts.at(-1)).toMatchObject({ monitor: true, selfCheck: true, resumed: false })
      await m.restart('m-1') // 同一模型 / provider 再启动：不自检
      expect(starts.at(-1)?.resumeSessionId).toBeUndefined()
      expect(prompts.at(-1)).toMatchObject({ monitor: true, selfCheck: false })
      const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { selfCheckKey?: string }>
      expect(saved['flagship-m-1'].selfCheckKey).toBe('sonnet|claude-official')
      // 模型变了：第一次启动再自检，之后恢复不自检
      const changed: ProjectConfig = { ...monitorProject, sessions: monitorProject.sessions.map((x) => (x.role === 'm-1' ? { ...x, model: 'opus' } : x)) }
      const m2 = make({ project: changed, initialPromptFor: (_r, o) => (prompts.push(o), 'x') })
      await m2.restart('m-1')
      expect(prompts.at(-1)).toMatchObject({ monitor: true, selfCheck: true })
      await m2.restart('m-1')
      expect(prompts.at(-1)).toMatchObject({ monitor: true, selfCheck: false })
    })

    it('fresh=true：任何角色都以新会话重启（不带 --resume，清掉旧 sessionId）', async () => {
      await seedWithSession()
      const m = make()
      await m.restart('worker-1', { fresh: true })
      const worker = starts.find((x) => x.name === 'flagship-worker-1')
      expect(worker?.resumeSessionId).toBeUndefined()
      expect(worker?.initialPrompt).toBe('hello worker-1')
      const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { sessionId?: string }>
      expect(saved['flagship-worker-1'].sessionId).toBeUndefined()
      expect(saved['flagship-triage'].sessionId).toBe('old-triage') // 其他会话不受影响
    })

    describe('freshOnNextStart（TK-218）', () => {
      type Rec = Record<string, { sessionId?: string; freshOnNextStart?: boolean }>
      const readRecs = async (): Promise<Rec> => JSON.parse(await readFile(sessionsFile(), 'utf8')) as Rec
      const worker = (): StartSpec | undefined => starts.filter((x) => x.name === 'flagship-worker-1').at(-1)

      it('置位后：重启 / 普通启动都以新会话启动，成功后清除标记', async () => {
        for (const kind of ['restart', 'start'] as const) {
          starts = []
          await seedWithSession()
          const m = make({ hasActiveTasks: async () => false })
          await m.markFreshOnNextStart('worker-1')
          expect((await readRecs())['flagship-worker-1'].freshOnNextStart).toBe(true)
          if (kind === 'restart') await m.restart('worker-1')
          else await m.start('worker-1')
          expect(worker()?.resumeSessionId).toBeUndefined()
          expect(worker()?.initialPrompt).toBe('hello worker-1')
          const saved = await readRecs()
          expect(saved['flagship-worker-1'].sessionId).toBeUndefined()
          expect(saved['flagship-worker-1'].freshOnNextStart).toBeUndefined()
          expect(saved['flagship-triage'].sessionId).toBe('old-triage')
        }
      })

      it('名下有进行中任务：保持 --resume 保留上下文，标记留到任务结束后', async () => {
        await seedWithSession()
        let active = true
        const m = make({ hasActiveTasks: async () => active })
        await m.markFreshOnNextStart('worker-1')
        await m.restart('worker-1')
        expect(worker()?.resumeSessionId).toBe('old-worker')
        expect((await readRecs())['flagship-worker-1'].freshOnNextStart).toBe(true)
        active = false
        await m.restart('worker-1')
        expect(worker()?.resumeSessionId).toBeUndefined()
        expect((await readRecs())['flagship-worker-1'].freshOnNextStart).toBeUndefined()
      })

      it('启动失败时不清除标记', async () => {
        await seedWithSession()
        const m = make()
        await m.markFreshOnNextStart('worker-1')
        startError = new Error('boom')
        await m.restart('worker-1')
        expect((await readRecs())['flagship-worker-1'].freshOnNextStart).toBe(true)
      })

      it('没置位时不影响普通重启（仍恢复）', async () => {
        await seedWithSession()
        const m = make()
        await m.restart('worker-1')
        expect(worker()?.resumeSessionId).toBe('old-worker')
      })
    })
  })

  describe('reviewer 迁到独立 worktree 后以新会话启动（TK-46 / TK-514）', () => {
    const reviewerSpec = (): StartSpec | undefined => starts.filter((x) => x.name === 'flagship-reviewer').at(-1)
    /** reviewer 带着旧流程的对话历史并已休眠（迁移前的状态） */
    const seedDormantReviewer = async (): Promise<void> => {
      await seedRecords('flagship-reviewer')
      const recs = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { sessionId?: string; restState?: string }>
      recs['flagship-reviewer'].sessionId = 'old-reviewer-sess'
      recs['flagship-reviewer'].restState = 'dormant'
      await writeFile(sessionsFile(), JSON.stringify(recs))
    }

    it('迁移（relocate）后被合并请求唤醒：以新会话启动（不带 --resume），工作目录是自己的 worktree', async () => {
      await seedDormantReviewer()
      const m = make()
      await m.reconcile() // 打开项目：休眠的 reviewer 保持原状
      expect(m.list().find((s) => s.role === 'reviewer')?.status).toBe('dormant')
      await m.relocate('reviewer', 'worktree') // projectLifecycle 在 migrateReviewerWorktree 成功后调用
      await m.wake('reviewer')
      const spec = reviewerSpec()
      expect(spec).toBeDefined()
      expect(spec?.resumeSessionId).toBeUndefined()
      expect(spec?.cwd).toBe('/wt/reviewer')
      m.stopPolling()
    })

    it('变体：relocate 之后、唤醒之前 app 重启（新建 SessionManager），结论相同', async () => {
      await seedDormantReviewer()
      const m1 = make()
      await m1.reconcile()
      await m1.relocate('reviewer', 'worktree')
      const m2 = make() // app 重启：新实例从 sessions.json 读回标记
      await m2.reconcile()
      await m2.wake('reviewer')
      expect(reviewerSpec()?.resumeSessionId).toBeUndefined()
      expect(reviewerSpec()?.cwd).toBe('/wt/reviewer')
      m2.stopPolling()
    })

    it('reviewer 的任何启动都是新会话（提示词变更 / 手动重启同样不恢复历史）；worker 仍按现有规则', async () => {
      await seedRecords('flagship-reviewer', 'flagship-worker-1')
      const recs = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { sessionId?: string }>
      recs['flagship-reviewer'].sessionId = 'old-reviewer-sess'
      recs['flagship-worker-1'].sessionId = 'old-worker-sess'
      await writeFile(sessionsFile(), JSON.stringify(recs))
      const m = make()
      await m.start('reviewer')
      await m.start('worker-1')
      expect(reviewerSpec()?.resumeSessionId).toBeUndefined()
      expect(starts.find((x) => x.name === 'flagship-worker-1')?.resumeSessionId).toBe('old-worker-sess')
      m.stopPolling()
    })
  })

  describe('提示词版本检测 (TK-55)', () => {
    let current: string | undefined
    const stale = (m: SessionManager, role: string): boolean | undefined => m.list().find((s) => s.role === role)?.promptStale
    const withVersions = (): SessionManager => make({ promptVersionFor: async () => current })

    it('启动时记录所用提示词版本；提示词文件变了之后存活会话被标记 promptStale，重启后清除', async () => {
      current = 'v1'
      const m = withVersions()
      await m.start('triage')
      const rec = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { promptVersion?: string }>
      expect(rec['flagship-triage'].promptVersion).toBe('v1')
      fake()
      alive = [entry('flagship-triage', { status: 'idle' })]
      m.startPolling()
      await tick(m)
      expect(stale(m, 'triage')).toBeUndefined() // 版本一致
      current = 'v2' // 提示词文件被改写（如附加提示词 / 模板升级）
      await tick(m)
      expect(stale(m, 'triage')).toBe(true)
      // 重启 = 重新启动并记录新版本
      alive = []
      await m.restart('triage')
      alive = [entry('flagship-triage', { status: 'idle' })]
      await tick(m)
      expect(stale(m, 'triage')).toBeUndefined()
      expect((JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { promptVersion?: string }>)['flagship-triage'].promptVersion).toBe('v2')
      m.stopPolling()
    })

    it('没有记录版本的存活会话（启动于版本检测出现之前）视为落后；离线 / 没有提示词文件的不标记', async () => {
      await seedRecords('flagship-triage', 'flagship-architect')
      current = 'v1'
      fake()
      alive = [entry('flagship-triage', { status: 'idle' })]
      const m = withVersions()
      m.startPolling()
      await tick(m)
      expect(stale(m, 'triage')).toBe(true)
      expect(stale(m, 'architect')).toBeUndefined() // 不存活
      current = undefined // 提示词文件不存在：无法判断，不标记
      await tick(m)
      expect(stale(m, 'triage')).toBeUndefined()
      m.stopPolling()
    })

    it('没有注入 promptVersionFor 时不做检测', async () => {
      await seedRecords('flagship-triage')
      fake()
      alive = [entry('flagship-triage', { status: 'idle' })]
      const m = make()
      m.startPolling()
      await tick(m)
      expect(stale(m, 'triage')).toBeUndefined()
      m.stopPolling()
    })
  })

  it('busy<->idle flips write no session_status event', async () => {
    fake()
    alive = [entry('flagship-triage', { status: 'busy' })]
    const m = make()
    m.startPolling()
    await tick(m)
    const before = (await events.list()).length
    alive = [entry('flagship-triage', { status: 'idle' })]
    await tick(m)
    alive = [entry('flagship-triage', { status: 'busy' })]
    await tick(m)
    m.stopPolling()
    expect(statusOf(m)).toBe('busy')
    expect((await events.list()).length).toBe(before)
  })

  it('poll errors log one error event until the message changes', async () => {
    fake()
    listError = new Error('e1')
    const m = make()
    m.startPolling()
    await tick(m)
    await tick(m)
    await tick(m)
    listError = new Error('e2')
    await tick(m)
    m.stopPolling()
    const errs = (await events.list()).filter((e) => e.kind === 'error')
    expect(errs).toHaveLength(2)
  })

  it('restart on an alive session stops before starting', async () => {
    const order: string[] = []
    alive = [entry('flagship-triage')]
    cli.stop = async (n) => {
      order.push(`stop:${n}`)
      alive = []
    }
    const origStart = cli.start
    cli.start = async (spec) => {
      order.push(`start:${spec.name}`)
      return origStart(spec)
    }
    const m = make()
    await m.reconcile()
    order.length = 0
    await m.restart('triage')
    expect(order).toEqual(['stop:bg-flagship-triage', 'start:flagship-triage'])
  })

  it('stop：claude 说 No job matching（后台会话本就不存在）视为已停止，不写 error 事件（TK-45）', async () => {
    alive = [entry('flagship-triage')]
    cli.stop = async (n) => {
      throw new Error(`停止会话 ${n} 失败（退出码 1）：No job matching '${n}'`)
    }
    const m = make()
    await m.reconcile()
    const before = (await events.list()).length // reconcile 对该夹具的无关告警不计入
    await expect(m.stop('triage')).resolves.toBeUndefined()
    expect(m.list().find((r) => r.role === 'triage')).toMatchObject({ status: 'offline', error: undefined })
    const added = (await events.list()).slice(before)
    expect(added.map((e) => e.kind)).toEqual(['session_status'])
    expect(added.some((e) => e.kind === 'error')).toBe(false)
    expect(added[0].text).toContain('后台会话已不存在')
  })

  it('stop：其他停止失败仍然是 error 并向上抛出', async () => {
    alive = [entry('flagship-triage')]
    cli.stop = async () => {
      throw new Error('停止会话失败（退出码 1）：permission denied')
    }
    const m = make()
    await m.reconcile()
    await expect(m.stop('triage')).rejects.toThrow('permission denied')
    expect((await events.list()).some((e) => e.kind === 'error' && e.text.includes('停止会话'))).toBe(true)
  })

  it('TK-193：restart 时 stop 之后列表仍短暂列着刚停止的会话——不能采纳它，必须启动新会话', async () => {
    // 复现：守护进程的 agents 列表在 stop 返回后仍列着旧会话；旧实现 doStart 把它当"已存活"采纳（status=idle、没有 session_started），
    // 随后它消失 → offline，restart 却已记为成功。
    alive = [entry('flagship-triage', { id: 'old-bg' })]
    cli.stop = async (id) => {
      stops.push(id) // 不从 alive 里移除：模拟列表滞后
    }
    const m = make()
    await m.reconcile()
    starts.length = 0
    const since = Date.now()
    await m.restart('triage')
    expect(starts.map((s) => s.name)).toEqual(['flagship-triage']) // 启动了新会话，没有采纳旧的
    expect(m.list().find((r) => r.role === 'triage')?.bgId).toBe('bg-flagship-triage')
    expect(await m.verifyStarted('triage', since, 0)).toEqual({ ok: true })
  })

  it('TK-193 verifyStarted：没有出现 session_started（只采纳了旧会话 / 没启动）判失败；启动后状态变 offline 判失败', async () => {
    fake() // 只伪造 setInterval / Date：文件 IO 与锁依赖真实 setTimeout
    alive = [entry('flagship-triage')]
    const m = make()
    await m.reconcile() // triage 已存活：采纳，没有 session_started
    const r = await m.verifyStarted('triage', Date.now() - 1000, 5000)
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.reason).toContain('没有出现 session_started')

    // 启动成功（有 session_started），但会话一直没出现在列表里：启动宽限（30 秒）到期判 failed → 核实失败
    // verifyStarted 的每次等待 = 推进 1 秒假时间并等这一轮轮询处理完（不依赖真实 IO 速度，高负载下也稳定）
    const m2: SessionManager = make({ sleep: () => tick(m2) })
    m2.startPolling()
    const since = Date.now()
    await m2.restart('worker-1')
    expect(m2.list().find((x) => x.role === 'worker-1')?.status).toBe('starting')
    const bad = await m2.verifyStarted('worker-1', since, 120_000)
    expect(bad.ok).toBe(false)
    expect(bad.ok === false && bad.reason).toContain('仍未出现')
    // 会话出现并 idle：确认通过
    const since2 = Date.now()
    await m2.restart('reviewer')
    alive = [entry('flagship-reviewer')] // 新会话出现在列表里
    expect(await m2.verifyStarted('reviewer', since2, 120_000)).toEqual({ ok: true })
    m2.stopPolling()
  })

  describe('恢复启动失败：带出守护进程的真实报错，恢复的会话不存在时回退新会话', () => {
    const crashLine = (bgId: string, reason: string): string => `[${new Date().toISOString()}] [bg] bg settled ${bgId} (crashed): ${reason}`
    const architect = (m: SessionManager): { status: string; error?: string } | undefined => m.list().find((x) => x.role === 'architect')
    const seedArchitect = async (sessionId: string): Promise<void> => {
      await mkdir(paths.projectDir('flagship'), { recursive: true })
      await writeFile(sessionsFile(), JSON.stringify({ 'flagship-architect': { cwd: '/repo', token: 't', sessionId } }))
    }
    const failStart = async (m: SessionManager): Promise<void> => {
      m.startPolling()
      await m.restart('architect')
      expect(architect(m)?.status).toBe('starting')
      vi.setSystemTime(Date.now() + 31_000)
      await tick(m)
    }

    it('启动宽限只计清醒时长：期间系统休眠不判启动失败（TK-579）', async () => {
      await seedArchitect('good-sid')
      fake()
      let awake = 2_000
      const m = make({ awake: () => awake })
      await failStart(m)
      expect(architect(m)?.status).toBe('starting')
      awake = 31_000
      await tick(m)
      expect(architect(m)?.status).toBe('failed')
    })

    it('--resume 的会话不存在：错误文本带真实原因，自动清掉 sessionId 以新会话重启（只回退一次）', async () => {
      await seedArchitect('stale-sid')
      fake()
      const m = make({ readDaemonLog: async () => crashLine('bg-flagship-architect', 'exit 1 before init — No conversation found with session ID: stale-sid') })
      await failStart(m)
      // 等第二次启动完整结束（已记录「已启动」事件、启动中标记已清除），而不是只等到 cli.start 被调用：
      // 启动收尾还有真实 IO，期间轮询会按设计跳过该角色，拨时间后就会误判仍在 starting（TK-450）
      await waitFor(async () => expect((await events.list()).filter((e) => e.text.includes('会话 flagship-architect 已启动'))).toHaveLength(2))
      expect(starts.filter((s) => s.name === 'flagship-architect')).toHaveLength(2)
      const [first, second] = starts.filter((s) => s.name === 'flagship-architect')
      expect(first.resumeSessionId).toBe('stale-sid')
      expect(second.resumeSessionId).toBeUndefined() // 回退为新会话
      const texts = (await events.list()).map((e) => e.text)
      expect(texts.some((t) => t.includes('无 pid') && t.includes('No conversation found with session ID: stale-sid'))).toBe(true)
      expect(texts.some((t) => t.includes('已不存在，改为新会话重启'))).toBe(true)
      const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { sessionId?: string }>
      expect(saved['flagship-architect'].sessionId).toBeUndefined()
      // 新会话也没起来：不再循环回退
      vi.setSystemTime(Date.now() + 31_000)
      await tick(m)
      expect(starts.filter((s) => s.name === 'flagship-architect')).toHaveLength(2)
      expect(architect(m)?.status).toBe('failed')
    })

    it('其他崩溃原因：错误文本带原因，但不回退、不重启', async () => {
      await seedArchitect('good-sid')
      fake()
      const m = make({ readDaemonLog: async () => crashLine('bg-flagship-architect', 'exit 1 before init — proxy refused') })
      await failStart(m)
      expect(architect(m)?.status).toBe('failed')
      expect(architect(m)?.error).toContain('守护进程报告 exit 1 before init — proxy refused')
      expect(starts.filter((s) => s.name === 'flagship-architect')).toHaveLength(1)
    })

    it('读不到守护进程日志：保持原有的“无 pid”错误文本', async () => {
      await seedArchitect('good-sid')
      fake()
      const m = make({ readDaemonLog: async () => Promise.reject(new Error('EACCES')) })
      await failStart(m)
      expect(architect(m)?.error).toMatch(/无 pid.*判定启动失败$/)
    })
  })

  it('TK-193 hasPendingOp：启停期间为 true，结束后为 false', async () => {
    const m = make()
    expect(m.hasPendingOp('triage')).toBe(false)
    const p = m.restart('triage')
    expect(m.hasPendingOp('triage')).toBe(true)
    await p
    await waitFor(() => expect(m.hasPendingOp('triage')).toBe(false))
  })

  it('TK-193 markUnrecoverable：标记 failed 并记错误事件', async () => {
    const m = make()
    await m.markUnrecoverable('triage', '自动拉起 3 次仍失败')
    expect(m.list().find((r) => r.role === 'triage')).toMatchObject({ status: 'failed', error: '自动拉起 3 次仍失败' })
    expect((await events.list()).some((e) => e.kind === 'error' && e.text.includes('3 次仍失败'))).toBe(true)
  })

  it.each([
    ['最后一次失败是启动失败', '自动拉起 3 次仍失败（最后一次：判定启动失败）', 'session_start'],
    ['最后一次失败是初始化失败', '自动拉起 3 次仍失败（最后一次：worktree 初始化失败）', 'session_setup'],
    ['其他原因：不归类、不通知', '自动拉起 3 次仍失败（最后一次：启动后会话进入 offline 状态）', undefined]
  ])('TK-730 自动拉起放弃：%s', async (_name, reason, what) => {
    const m = make()
    await m.markUnrecoverable('triage', reason)
    const e = (await events.list()).find((x) => x.kind === 'error' && x.text === reason)
    if (!e?.ref) throw new Error('没有记下错误事件')
    const action = eventAction(e)
    expect(action?.type === 'failure' ? action.what : undefined).toBe(what)
    expect(classifyEvent(e, 'demo', new Set([e.ref])) !== undefined).toBe(what !== undefined)
  })

  it('restart on an offline session does not throw and starts it', async () => {
    const stops: string[] = []
    cli.stop = async (n) => {
      stops.push(n)
    }
    const m = make()
    await m.restart('triage')
    expect(stops).toEqual([])
    expect(starts).toHaveLength(1)
  })

  it('restart while starting (no pid yet) stops by bgId before the second start', async () => {
    const order: string[] = []
    cli.stop = async (n) => {
      order.push(`stop:${n}`)
    }
    const origStart = cli.start
    cli.start = async (spec) => {
      order.push(`start:${spec.name}`)
      return origStart(spec)
    }
    const m = make()
    await m.start('triage')
    expect(statusOf(m)).toBe('starting')
    await m.restart('triage')
    expect(order).toEqual(['start:flagship-triage', 'stop:bg-flagship-triage', 'start:flagship-triage'])
  })

  it('stop on an alive session calls cli.stop with the live bg id (never the name) and marks offline', async () => {
    alive = [entry('flagship-triage', { id: 'a1b2c3d4' })]
    const stops: string[] = []
    cli.stop = async (id) => {
      stops.push(id)
      alive = []
    }
    const m = make()
    await m.reconcile()
    await m.stop('triage')
    expect(stops).toEqual(['a1b2c3d4'])
    expect(statusOf(m)).toBe('offline')
  })

  it('resume start uses the resume prompt instead of the initial prompt', async () => {
    const m0 = make()
    await m0.reconcile()
    const saved = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, Record<string, string>>
    saved['flagship-worker-1'].sessionId = 'old-sid'
    await writeFile(sessionsFile(), JSON.stringify(saved))
    starts = []
    await make().reconcile()
    expect(starts.find((s) => s.name === 'flagship-worker-1')).toMatchObject({
      resumeSessionId: 'old-sid',
      initialPrompt: 'resume worker-1'
    })
    expect(starts.find((s) => s.name === 'flagship-triage')?.initialPrompt).toBe('hello triage')
  })

  it('concurrent start of the same role launches once', async () => {
    const m = make()
    await Promise.all([m.start('triage'), m.start('triage')])
    expect(starts).toHaveLength(1)
    await m.start('triage') // status is starting -> no-op
    expect(starts).toHaveLength(1)
  })

  it('start on an alive session does not launch another', async () => {
    alive = [entry('flagship-triage')]
    const m = make()
    await m.start('triage')
    expect(starts).toHaveLength(0)
    expect(statusOf(m)).toBe('idle')
  })

  it('concurrent reconcile starts each missing role once', async () => {
    const m = make()
    await Promise.all([m.reconcile(), m.reconcile()])
    expect(starts).toHaveLength(4)
  })

  it('reconcile with corrupt sessions.json logs an error event and rethrows', async () => {
    await mkdir(paths.projectDir('flagship'), { recursive: true })
    await writeFile(sessionsFile(), '{nope')
    await expect(make().reconcile()).rejects.toThrow()
    expect((await events.list()).some((e) => e.kind === 'error')).toBe(true)
  })

  it('alive session with mismatched cwd is adopted with error and event', async () => {
    alive = [entry('flagship-triage', { cwd: '/elsewhere' })]
    const m = make()
    await m.reconcile()
    const t = m.list().find((s) => s.role === 'triage')
    expect(t?.status).toBe('idle')
    expect(t?.error).toContain('/elsewhere')
    expect(t?.error).toContain('/repo')
    expect(starts.map((s) => s.name)).not.toContain('flagship-triage')
    expect((await events.list()).some((e) => e.kind === 'error' && e.text.includes('/elsewhere'))).toBe(true)
  })

  it('alive session without token record gets rt.error', async () => {
    alive = [entry('flagship-triage', { cwd: '/repo' })]
    const m = make()
    await m.reconcile()
    expect(m.list().find((s) => s.role === 'triage')?.error).toContain('令牌')
  })

  it('polling during an in-flight start does not mark offline', async () => {
    fake()
    let release: () => void = () => undefined
    let called = false
    cli.start = async (spec) => {
      await new Promise<void>((r) => {
        release = r
        called = true
      })
      return { bgId: `bg-${spec.name}` }
    }
    const m = make()
    const p = m.start('triage')
    await waitFor(() => expect(called).toBe(true))
    m.startPolling()
    await tick(m)
    await tick(m)
    await tick(m)
    release()
    await p
    expect(statusOf(m)).toBe('starting')
    expect((await events.list()).filter((e) => e.kind === 'session_status')).toHaveLength(0)
    expect(m.list()[0].bgId).toBe('bg-flagship-triage')
    m.stopPolling()
  })

  it('no pid 30s after start marks failed with an error event', async () => {
    fake()
    const m = make()
    await m.start('triage')
    m.startPolling()
    await tick(m)
    expect(statusOf(m)).toBe('starting')
    vi.setSystemTime(Date.now() + 31_000)
    await tick(m)
    m.stopPolling()
    expect(m.list().find((s) => s.role === 'triage')).toMatchObject({ status: 'failed' })
    expect((await events.list()).some((e) => e.kind === 'error' && e.text.includes('triage'))).toBe(true)
  })

  it('TK-568 cli.start 本身耗时很久：宽限从 cli.start 返回后起算，返回后 10 秒仍无 pid 保持 starting', async () => {
    fake()
    const slowCli = {
      ...cli,
      start: async (spec: StartSpec): Promise<{ bgId: string }> => {
        vi.setSystemTime(Date.now() + 25_000) // 启动命令慢：返回时已过 25 秒
        starts.push(spec)
        return { bgId: `bg-${spec.name}` }
      }
    }
    const m = make({ cli: slowCli })
    await m.start('triage')
    m.startPolling()
    await tick(m)
    expect(statusOf(m)).toBe('starting') // 刚返回：宽限未过
    vi.setSystemTime(Date.now() + 10_000) // 返回后 10 秒，仍未见 pid
    await tick(m)
    expect(statusOf(m)).toBe('starting')
    vi.setSystemTime(Date.now() + 31_000) // 返回后超过 30 秒仍无 pid，才判失败
    await tick(m)
    m.stopPolling()
    expect(m.list().find((s) => s.role === 'triage')).toMatchObject({ status: 'failed' })
  })

  it('failed sessions.json refresh is retried next tick and does not abort other roles', async () => {
    await seedRecords('flagship-triage', 'flagship-architect')
    fake()
    alive = [entry('flagship-triage'), entry('flagship-architect')]
    const m = make()
    // block writes: make the lock file a directory so withLock fails
    const lock = join(paths.projectDir('flagship'), 'sessions.lock')
    await mkdir(lock, { recursive: true })
    m.startPolling()
    await tick(m)
    const list = m.list()
    expect(list.find((s) => s.role === 'triage')?.bgId).toBeUndefined()
    expect(list.find((s) => s.role === 'architect')?.status).toBe('idle')
    await rm(lock, { recursive: true })
    await tick(m)
    m.stopPolling()
    expect(m.list().find((s) => s.role === 'triage')?.bgId).toBe('bg-flagship-triage')
  })
})

describe('SessionManager with real git worktrees', () => {
  it('restart still starts a worker whose worktree was switched to a task branch', async () => {
    const run = promisify(execFile)
    const sh = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout.trim()
    const root = await realpath(tmp)
    const repo = join(root, 'repo')
    await mkdir(repo)
    await sh(repo, 'init', '-b', 'main')
    await sh(repo, 'config', 'user.name', 'T')
    await sh(repo, 'config', 'user.email', 't@e.com')
    await sh(repo, 'commit', '--allow-empty', '-m', 'init')
    const real: ProjectConfig = { ...project, repoPath: repo, worktreeRoot: join(root, 'wts') }
    const m = make({ project: real, git: undefined })
    await m.start('worker-1')
    expect(m.list().find((s) => s.role === 'worker-1')?.status).toBe('starting')
    const wt = join(root, 'wts', 'worker-1')
    await sh(wt, 'switch', '-c', 'task/TK-1-x')
    await m.restart('worker-1')
    const rt = m.list().find((s) => s.role === 'worker-1')
    expect(rt?.error).toBeUndefined()
    expect(rt?.status).toBe('starting')
    expect(starts.filter((s) => s.name === 'flagship-worker-1')).toHaveLength(2)
    expect(await sh(wt, 'branch', '--show-current')).toBe('task/TK-1-x')
  })
})

describe('游离会话（TK-70）', () => {
  const strayEntry = (id: string, extra: Partial<AgentListEntry> = {}): AgentListEntry => entry('flagship-worker-1', { id, ...extra })
  const worker = (m: SessionManager): ReturnType<SessionManager['list']>[number] | undefined => m.list().find((x) => x.role === 'worker-1')
  const poll = async (m: SessionManager): Promise<void> => {
    const done = new Promise<void>((resolve) => m.once('polled', resolve))
    vi.advanceTimersByTime(1000)
    await done
  }
  const fake = (): void => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  }
  async function seedManaged(bgId: string): Promise<void> {
    await mkdir(paths.projectDir('flagship'), { recursive: true })
    await writeFile(sessionsFile(), JSON.stringify({ 'flagship-worker-1': { cwd: '/wt/worker-1', token: 't', bgId } }))
  }

  it('轮询发现同名不同 id 的后台会话：标为游离（受管的按记录的 bgId 认定，不会来回切换），写一次事件', async () => {
    await seedManaged('13bfa854')
    fake()
    alive = [strayEntry('69ff2f5b', { cwd: '/wt/worker-1' }), strayEntry('13bfa854', { cwd: '/wt/worker-1' })]
    const m = make()
    m.startPolling()
    await poll(m)
    expect(worker(m)?.bgId).toBe('13bfa854')
    expect(worker(m)?.strays).toEqual([{ id: '69ff2f5b', cwd: '/wt/worker-1', status: 'idle' }])
    await poll(m)
    await poll(m)
    expect(worker(m)?.bgId).toBe('13bfa854') // 不因列表顺序来回改写
    const errs = (await events.list()).filter((e) => e.kind === 'error' && e.text.includes('发现同名游离会话'))
    expect(errs).toHaveLength(1) // 每个游离会话只记一次
    expect(errs[0].text).toContain('69ff2f5b')
    m.stopPolling()
  })

  it('没有游离会话时 strays 为空；非本项目同名与交互会话不算', async () => {
    await seedManaged('13bfa854')
    fake()
    alive = [strayEntry('13bfa854'), entry('other-worker-1', { id: 'zzz' }), strayEntry('iii', { kind: 'interactive' })]
    const m = make()
    m.startPolling()
    await poll(m)
    expect(worker(m)?.strays).toBeUndefined()
    m.stopPolling()
  })

  it('停止游离会话：只停游离的（按 id），受管会话不动，标记清除并写事件', async () => {
    await seedManaged('13bfa854')
    fake()
    alive = [strayEntry('13bfa854'), strayEntry('69ff2f5b')]
    const m = make()
    m.startPolling()
    await poll(m)
    await m.handleStray('worker-1', 'stop')
    expect(stops).toEqual(['69ff2f5b'])
    expect(worker(m)?.strays).toBeUndefined()
    expect((await events.list()).some((e) => e.text.includes('已停止 flagship-worker-1 的同名游离会话：69ff2f5b'))).toBe(true)
    m.stopPolling()
  })

  it('停止时 claude 说没有这个会话（本来就不在了）视为已停止；其他错误抛出且标记保留', async () => {
    await seedManaged('13bfa854')
    fake()
    alive = [strayEntry('13bfa854'), strayEntry('69ff2f5b')]
    const m = make()
    m.startPolling()
    await poll(m)
    cli.stop = async () => {
      throw new Error('No job matching "69ff2f5b"')
    }
    await m.handleStray('worker-1', 'stop')
    expect(worker(m)?.strays).toBeUndefined()
    alive = [strayEntry('13bfa854'), strayEntry('69ff2f5b')]
    await poll(m)
    expect(worker(m)?.strays).toHaveLength(1)
    cli.stop = async () => {
      throw new Error('permission denied')
    }
    await expect(m.handleStray('worker-1', 'stop')).rejects.toThrow('permission denied')
    expect(worker(m)?.strays).toHaveLength(1)
    m.stopPolling()
  })

  it('忽略：本次运行不再弹框（标记 ignored 保留在左栏），之后的轮询不会再把它当新的写事件', async () => {
    await seedManaged('13bfa854')
    fake()
    alive = [strayEntry('13bfa854'), strayEntry('69ff2f5b')]
    const m = make()
    m.startPolling()
    await poll(m)
    await m.handleStray('worker-1', 'ignore')
    expect(worker(m)?.strays).toEqual([{ id: '69ff2f5b', cwd: '/x', status: 'idle', ignored: true }])
    expect(stops).toEqual([])
    await poll(m)
    expect(worker(m)?.strays?.[0].ignored).toBe(true)
    expect((await events.list()).filter((e) => e.text.includes('发现同名游离会话'))).toHaveLength(1)
    m.stopPolling()
  })

  it('改为由 app 管理：停止当前受管会话与其余游离会话，记录改指向被选中的游离会话', async () => {
    await seedManaged('13bfa854')
    fake()
    alive = [strayEntry('13bfa854'), strayEntry('69ff2f5b'), strayEntry('77777777')]
    const m = make()
    m.startPolling()
    await poll(m)
    expect(worker(m)?.strays?.map((x) => x.id)).toEqual(['69ff2f5b', '77777777'])
    await m.handleStray('worker-1', 'adopt')
    expect(stops).toEqual(['13bfa854', '77777777'])
    expect(worker(m)?.bgId).toBe('69ff2f5b')
    expect(worker(m)?.strays).toBeUndefined()
    const rec = JSON.parse(await readFile(sessionsFile(), 'utf8')) as Record<string, { bgId?: string }>
    expect(rec['flagship-worker-1'].bgId).toBe('69ff2f5b')
    m.stopPolling()
  })

  it('没有游离会话时 handleStray 为空操作；未知角色报错', async () => {
    const m = make()
    await m.handleStray('worker-1', 'stop')
    expect(stops).toEqual([])
    await expect(m.handleStray('nobody', 'stop')).rejects.toThrow('未知的会话角色')
  })

  it('启动对账：同名多个存活会话时关联的是记录里的 bgId 对应的那个，不是列表里的第一个', async () => {
    await seedManaged('13bfa854')
    alive = [strayEntry('69ff2f5b'), strayEntry('13bfa854')]
    const m = make()
    await m.start('worker-1')
    expect(worker(m)?.bgId).toBe('13bfa854')
    expect(starts).toEqual([]) // 没有重复启动
  })

  it('预防：旧的 bgId 还没确认停止（如启动超时判失败但进程还在）时，启动新会话前先停掉它', async () => {
    await seedManaged('stale-id')
    const m = make()
    // 模拟：内存里还留着上次启动的 bgId（会话 failed，但没有确认停止）
    ;(m as unknown as { sessions: Map<string, { bgId?: string; status: string }> }).sessions.get('worker-1')!.bgId = 'stale-id'
    ;(m as unknown as { sessions: Map<string, { bgId?: string; status: string }> }).sessions.get('worker-1')!.status = 'failed'
    const order: string[] = []
    cli.stop = async (id) => void order.push(`stop:${id}`)
    cli.start = async (spec) => {
      order.push(`start:${spec.name}`)
      return { bgId: `bg-${spec.name}` }
    }
    await m.start('worker-1')
    expect(order).toEqual(['stop:stale-id', 'start:flagship-worker-1'])
  })

  it('预防：旧会话已经不在（No job matching）不影响启动；正常重启路径（先 stop 再 start）不会多停一次', async () => {
    await seedManaged('stale-id')
    const m = make()
    ;(m as unknown as { sessions: Map<string, { bgId?: string; status: string }> }).sessions.get('worker-1')!.bgId = 'stale-id'
    ;(m as unknown as { sessions: Map<string, { bgId?: string; status: string }> }).sessions.get('worker-1')!.status = 'failed'
    cli.stop = async () => {
      throw new Error('No job matching "stale-id"')
    }
    await m.start('worker-1')
    expect(starts.map((x) => x.name)).toEqual(['flagship-worker-1'])
    // 正常重启：doStop 已清掉 bgId，doStart 不会再额外停一次
    alive = [strayEntry('bg-flagship-worker-1')]
    stops.length = 0
    cli.stop = async (id) => void stops.push(id)
    await m.restart('worker-1')
    expect(stops).toEqual(['bg-flagship-worker-1'])
  })
})
