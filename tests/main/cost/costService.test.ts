import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CostService, defaultSessionCwds } from '../../../src/main/cost/costService'
import { encodeProjectDir } from '../../../src/main/session/contextUsage'
import type { ProjectConfig } from '../../../src/shared/types'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fs-costsvc-'))
})
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

const cfg: ProjectConfig = {
  slug: 'p',
  name: 'P',
  repoPath: '/repo/p',
  mainBranch: 'develop',
  goal: 'g',
  worktreeRoot: '/repo/p-worktrees',
  sessions: [
    { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'e' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'e' },
    { role: 'reviewer', model: 'sonnet', cwd: 'integration', modelProvider: 'e' }
  ]
}

const line = (id: string, min: number): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: 's1',
    timestamp: new Date(Date.parse('2026-11-13T09:00:00Z') + min * 60_000).toISOString(),
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 0, output_tokens: 1_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
  })

describe('defaultSessionCwds', () => {
  it('repo / worktree / integration 推算各会话目录', () => {
    expect(defaultSessionCwds(cfg).sort()).toEqual(['/repo/p', '/repo/p-worktrees/integration', '/repo/p-worktrees/worker-1'].sort())
  })
})

describe('CostService', () => {
  function make(over: { onChange?: () => void; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval } = {}): { svc: CostService; tdir: string } {
    const claude = join(root, 'claude')
    const svc = new CostService({
      dataDir: join(root, 'data'),
      projectDir: (s) => join(root, 'data', 'projects', s),
      listProjects: async () => [cfg],
      sessionName: (s, r) => `${s}-${r}`,
      events: async () => [],
      tasks: async () => [],
      claudeProjectsDir: claude,
      sessionCwds: () => ['/repo/p-worktrees/worker-1'],
      ...over
    })
    return { svc, tdir: join(claude, encodeProjectDir('/repo/p-worktrees/worker-1')) }
  }

  it('从会话 cwd 对应的 transcript 目录汇总，agent 名按 agent-name 解析', async () => {
    const { svc, tdir } = make()
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 's1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-1', sessionId: 's1' }), line('m1', 0), line('m2', 1)].join('\n') + '\n')
    const s = await svc.summary({ range: {} })
    expect(s.projects[0].agents).toHaveLength(1)
    expect(s.projects[0].agents[0]).toMatchObject({ role: 'worker-1', session: 'p-worker-1', group: 'worker' })
    expect(s.totals.costUsd).toBeCloseTo(20, 6)
  })

  it('TK-190：项目建立索引后新增的 worker（如 worker-glm）也被统计（会话名单随最新配置，不是首次建索引时的快照）', async () => {
    let current: ProjectConfig = cfg
    const claude = join(root, 'claude')
    const glmDir = join(claude, encodeProjectDir('/repo/p-worktrees/worker-glm'))
    const svc = new CostService({
      dataDir: join(root, 'data'),
      projectDir: (s) => join(root, 'data', 'projects', s),
      listProjects: async () => [current],
      sessionName: (s, r) => `${s}-${r}`,
      events: async () => [],
      tasks: async () => [],
      claudeProjectsDir: claude,
      sessionCwds: (c) => defaultSessionCwds(c)
    })
    expect((await svc.summary({ range: {} })).totals.messages).toBe(0) // 先用旧配置建好索引
    current = { ...cfg, sessions: [...cfg.sessions, { role: 'worker-glm', model: 'glm-5.3-flash[1m]', cwd: 'worktree', modelProvider: 'glm' }] }
    await mkdir(glmDir, { recursive: true })
    await writeFile(join(glmDir, 'g1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-glm', sessionId: 'g1' }), line('g-1', 0)].join('\n') + '\n')
    const s = await svc.summary({ range: {} })
    expect(s.totals.messages).toBe(1)
    expect(s.projects[0].agents.map((a) => a.session)).toContain('p-worker-glm')
  })

  it('sessions.json 的历史 sessionId 可补认没有 agent-name 的 transcript', async () => {
    const { svc, tdir } = make()
    await mkdir(tdir, { recursive: true })
    await mkdir(join(root, 'data', 'projects', 'p'), { recursive: true })
    await writeFile(join(root, 'data', 'projects', 'p', 'sessions.json'), JSON.stringify({ 'p-worker-1': { sessionId: 's2', token: 't', cwd: '/repo/p-worktrees/worker-1', history: [{ sessionId: 's1', to: '2026-11-13T05:00:00Z' }] } }))
    await writeFile(join(tdir, 's1.jsonl'), line('m1', 0) + '\n')
    expect((await svc.summary({ range: {} })).totals.messages).toBe(1)
  })

  it('订阅者存在时定时增量扫描，有新增才通知；取消订阅后停止', async () => {
    let tick: (() => void) | undefined
    let cleared = false
    const onChange = vi.fn()
    const { svc, tdir } = make({
      onChange,
      setInterval: ((fn: () => void) => {
        tick = fn
        return 1 as unknown as ReturnType<typeof setInterval>
      }) as unknown as typeof setInterval,
      clearInterval: (() => {
        cleared = true
      }) as unknown as typeof clearInterval
    })
    await mkdir(tdir, { recursive: true })
    const f = join(tdir, 's1.jsonl')
    await writeFile(f, [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-1', sessionId: 's1' }), line('m1', 0)].join('\n') + '\n')
    expect(tick).toBeUndefined() // 没有订阅者时不扫描
    svc.subscribe(1, true)
    expect(tick).toBeDefined()
    await svc.tick()
    expect(onChange).toHaveBeenCalledTimes(1)
    await svc.tick()
    expect(onChange).toHaveBeenCalledTimes(1) // 没有新增不通知
    await appendFile(f, line('m2', 1) + '\n')
    await svc.tick()
    expect(onChange).toHaveBeenCalledTimes(2)
    svc.subscribe(1, false)
    expect(cleared).toBe(true)
  })

  it('rebuild 清缓存后重新统计，并通知', async () => {
    const onChange = vi.fn()
    const { svc, tdir } = make({ onChange })
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 's1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-1', sessionId: 's1' }), line('m1', 0)].join('\n') + '\n')
    await svc.summary({ range: {} })
    await svc.rebuild()
    expect(onChange).toHaveBeenCalledTimes(1)
    expect((await svc.summary({ range: {} })).totals.messages).toBe(1)
  })
})
