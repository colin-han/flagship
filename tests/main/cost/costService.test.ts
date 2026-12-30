import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CostService, defaultSessionCwds } from '../../../src/main/cost/costService'
import { encodeProjectDir } from '../../../src/main/session/contextUsage'
import { SETUP_ASSISTANT_ROLE, COORDINATOR_COST_SLUG, UNATTRIBUTED_SLUG, type ModelPrice } from '../../../src/shared/cost'
import type { ProjectConfig } from '../../../src/shared/types'
import { waitFor } from '../../helpers/waitFor'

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

// 固定时钟：分钟库按 30 天保留期裁剪，必须注入而不能用真实 Date.now，否则测试数据会随运行日期过期（TK-506）
const NOW = Date.parse('2026-11-14T12:00:00Z')

const line = (id: string, min: number): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: 's1',
    timestamp: new Date(Date.parse('2026-11-13T09:00:00Z') + min * 60_000).toISOString(),
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 0, output_tokens: 1_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
  })

describe('defaultSessionCwds', () => {
  it('Monitor 改到主工作目录后，原 worktree 里的历史会话仍在统计范围（TK-660）', () => {
    const c: ProjectConfig = { ...cfg, sessions: [{ role: 'm-1', model: 'sonnet', cwd: 'integration', modelProvider: 'claude-official', kind: 'monitor' }] }
    expect(defaultSessionCwds(c)).toContain('/repo/p-worktrees/m-1')
  })

  it('repo / worktree / integration 推算各会话目录', () => {
    expect(defaultSessionCwds(cfg).sort()).toEqual(['/repo/p', '/repo/p-worktrees/integration', '/repo/p-worktrees/worker-1'].sort())
  })
})

describe('CostService', () => {
  function make(over: { onChange?: () => void; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval; activeSlugs?: () => ReadonlySet<string>; now?: () => number; prices?: () => Readonly<Record<string, ModelPrice>> | undefined } = {}): { svc: CostService; tdir: string } {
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
      now: () => NOW,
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

  it('app 建的目录（合并目录、父任务目录）：关掉「app 自动合并」、目录删掉之后，全量重算仍计入以前的费用', async () => {
    const { svc } = make()
    const write = async (name: string): Promise<void> => {
      const dir = join(root, 'claude', encodeProjectDir(`/repo/p-worktrees/${name}`))
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, `${name}.jsonl`), [JSON.stringify({ type: 'agent-name', agentName: 'p-reviewer', sessionId: name }), line(name, 0).replace('"s1"', `"${name}"`)].join('\n') + '\n')
    }
    for (const name of ['merge', 'parent-TK-1', 'parent-TK-2']) await write(name)
    expect((await svc.summary({ range: {} })).totals.messages).toBe(0) // 没有归属记录：不是 app 建的
    const dir = join(root, 'data', 'projects', 'p')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'merge-dir.json'), '{"phase":"ready"}')
    await writeFile(join(dir, 'parent-dirs.json'), JSON.stringify({ 'TK-1': { setupAt: 'x' }, 'TK-2': { gone: true } }))
    expect(cfg.appMerge).toBeUndefined()
    const again = make().svc
    await again.rebuild()
    expect((await again.summary({ range: {} })).totals.messages).toBe(3)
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
      sessionCwds: (c) => defaultSessionCwds(c),
      now: () => NOW
    })
    expect((await svc.summary({ range: {} })).totals.messages).toBe(0) // 先用旧配置建好索引
    current = { ...cfg, sessions: [...cfg.sessions, { role: 'worker-glm', model: 'glm-5.3-flash[1m]', cwd: 'worktree', modelProvider: 'glm' }] }
    await mkdir(glmDir, { recursive: true })
    await writeFile(join(glmDir, 'g1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-glm', sessionId: 'g1' }), line('g-1', 0)].join('\n') + '\n')
    const s = await svc.summary({ range: {} })
    expect(s.totals.messages).toBe(1)
    expect(s.projects[0].agents.map((a) => a.session)).toContain('p-worker-glm')
  })

  describe('建项目助手会话的成本归属（TK-475）', () => {
    const setupName = 'flagship-setup-abc-1'
    const repo = '/repo/p'
    const mkSvc = (listed: () => ProjectConfig[], activeSlugs?: () => ReadonlySet<string>): { svc: CostService; dir: string } => {
      const claude = join(root, 'claude')
      const svc = new CostService({
        dataDir: join(root, 'data'),
        projectDir: (s) => join(root, 'data', 'projects', s),
        listProjects: async () => listed(),
        sessionName: (s, r) => `${s}-${r}`,
        events: async () => [],
        tasks: async () => [],
        claudeProjectsDir: claude,
        sessionCwds: () => ['/repo/p-worktrees/worker-1'],
        now: () => NOW,
        ...(activeSlugs ? { activeSlugs } : {})
      })
      return { svc, dir: join(claude, encodeProjectDir(repo)) }
    }
    const writeTranscript = async (dir: string): Promise<void> => {
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'setup1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: setupName, sessionId: 'setup1' }), line('s-1', 0), line('s-2', 1)].join('\n') + '\n')
    }

    it('没建成项目：费用计入「未归属」行，只在「全部项目」视图里出现', async () => {
      const { svc, dir } = mkSvc(() => [cfg])
      await svc.registerSetupSession({ sessionName: setupName, repoPath: repo })
      await writeTranscript(dir)
      const all = await svc.summary({ range: {} })
      const row = all.projects.find((p) => p.slug === UNATTRIBUTED_SLUG)
      expect(row).toMatchObject({ name: '未归属' })
      expect(row?.totals.messages).toBe(2)
      expect(row?.agents[0]).toMatchObject({ role: SETUP_ASSISTANT_ROLE, session: setupName })
      expect(all.totals.costUsd).toBeCloseTo(20, 6)
      // 选了具体项目：不显示「未归属」
      expect((await svc.summary({ range: {}, projects: ['p'] })).projects.map((p) => p.slug)).toEqual(['p'])
    })

    it('建成了项目：记进新项目的助手会话计入该项目（标「建项目助手」），不再计入「未归属」，不重复统计', async () => {
      let current: ProjectConfig = cfg
      const { svc, dir } = mkSvc(() => [current])
      await svc.registerSetupSession({ sessionName: setupName, repoPath: repo })
      await writeTranscript(dir)
      expect((await svc.summary({ range: {} })).projects.map((p) => p.slug)).toContain(UNATTRIBUTED_SLUG) // 创建前先算未归属
      current = { ...cfg, setupAssistantSession: setupName } // 创建项目：把助手会话名记进新项目
      const s = await svc.summary({ range: {} })
      expect(s.projects.map((p) => p.slug)).toEqual(['p'])
      expect(s.projects[0].agents.map((a) => a.role)).toContain(SETUP_ASSISTANT_ROLE)
      expect(s.projects[0].totals.messages).toBe(2)
      expect(s.totals.messages).toBe(2) // 总数里只有一份
    })

    it('助手中途换过仓库（TK-481）：两个仓库目录里的会话费用都统计（未归属与建成项目后都一样）', async () => {
      let current: ProjectConfig = cfg
      const { svc, dir } = mkSvc(() => [current])
      const newRepo = '/repo/other-repo'
      await svc.registerSetupSession({ sessionName: setupName, repoPath: repo })
      await svc.registerSetupSession({ sessionName: setupName, repoPath: repo }) // 重复登记不产生多条
      await svc.registerSetupSession({ sessionName: setupName, repoPath: newRepo })
      await writeTranscript(dir) // 换仓库前：旧仓库目录里 2 条
      const newDir = join(root, 'claude', encodeProjectDir(newRepo))
      await mkdir(newDir, { recursive: true })
      await writeFile(join(newDir, 'setup2.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: setupName, sessionId: 'setup2' }), line('s-3', 2)].join('\n') + '\n')
      const un = await svc.summary({ range: {} })
      expect(un.projects.find((p) => p.slug === UNATTRIBUTED_SLUG)?.totals.messages).toBe(3)
      // 建成项目（仓库是换后的新仓库）：旧仓库里换仓库前的费用也计入该项目
      current = { ...cfg, repoPath: newRepo, setupAssistantSession: setupName }
      const built = await svc.summary({ range: {} })
      expect(built.projects.map((p) => p.slug)).toEqual(['p'])
      expect(built.projects[0].totals.messages).toBe(3)
    })

    it('「未归属」不受常驻扫描的 activeSlugs 限制（它不属于任何项目）', async () => {
      const { svc, dir } = mkSvc(() => [cfg], () => new Set())
      await svc.registerSetupSession({ sessionName: setupName, repoPath: repo })
      await writeTranscript(dir)
      expect(await svc.refresh()).toBe(true)
      expect((await svc.summary({ range: {} })).projects.find((p) => p.slug === UNATTRIBUTED_SLUG)?.totals.messages).toBe(2)
    })

    it('没有登记过助手会话：汇总里没有「未归属」行', async () => {
      const { svc } = mkSvc(() => [cfg])
      expect((await svc.summary({ range: {} })).projects.map((p) => p.slug)).toEqual(['p'])
    })
  })

  it('协调者单独一行，不算进任何项目，只在「全部项目」视图里出现', async () => {
    const cwd = '/data/coordinator/cwd'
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
      now: () => NOW,
      coordinator: { session: 'flagship-coordinator', cwd }
    })
    expect((await svc.summary({ range: {} })).projects.map((p) => p.slug)).toEqual(['p'])
    const dir = join(claude, encodeProjectDir(cwd))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'c1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: 'flagship-coordinator', sessionId: 'c1' }), line('c-1', 0), line('c-2', 1)].join('\n') + '\n')
    const all = await svc.summary({ range: {} })
    expect(all.projects.find((p) => p.slug === 'p')?.totals.messages).toBe(0)
    expect(all.projects.find((p) => p.slug === COORDINATOR_COST_SLUG)).toMatchObject({ name: '协调者', totals: { messages: 2 }, agents: [{ role: '协调者' }] })
    expect((await svc.summary({ range: {}, projects: ['p'] })).projects.map((p) => p.slug)).toEqual(['p'])
  })

  it('sessions.json 的历史 sessionId 可补认没有 agent-name 的 transcript', async () => {
    const { svc, tdir } = make()
    await mkdir(tdir, { recursive: true })
    await mkdir(join(root, 'data', 'projects', 'p'), { recursive: true })
    await writeFile(join(root, 'data', 'projects', 'p', 'sessions.json'), JSON.stringify({ 'p-worker-1': { sessionId: 's2', token: 't', cwd: '/repo/p-worktrees/worker-1', history: [{ sessionId: 's1', to: '2026-11-13T05:00:00Z' }] } }))
    await writeFile(join(tdir, 's1.jsonl'), line('m1', 0) + '\n')
    expect((await svc.summary({ range: {} })).totals.messages).toBe(1)
  })

  it('常驻每分钟增量扫描（不依赖面板是否打开），有新增才通知；dispose 后停止', async () => {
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
    expect(tick).toBeUndefined() // 启动前不扫描
    svc.startAuto() // 没有任何窗口订阅，照样开始
    expect(tick).toBeDefined()
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1)) // 启动时立即扫一次
    await svc.tick()
    expect(onChange).toHaveBeenCalledTimes(1) // 没有新增不通知
    await appendFile(f, line('m2', 1) + '\n')
    await svc.tick()
    expect(onChange).toHaveBeenCalledTimes(2)
    svc.subscribe(1, true)
    svc.subscribe(1, false) // 面板开关不影响常驻扫描
    expect(cleared).toBe(false)
    svc.dispose()
    expect(cleared).toBe(true)
  })

  it('TK-317：每分钟扫描把新增消息按消息时间汇总进 minutes.jsonl；面板从未打开也入库；只扫描已启动的项目', async () => {
    const active = new Set<string>()
    const { svc, tdir } = make({ activeSlugs: () => active })
    await mkdir(tdir, { recursive: true })
    const f = join(tdir, 's1.jsonl')
    await writeFile(f, [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-1', sessionId: 's1' }), line('m1', 0), line('m2', 0)].join('\n') + '\n')
    await svc.tick() // 项目未启动：不扫描
    const minutesFile = join(root, 'data', 'cost', 'p', 'minutes.jsonl')
    await expect(readFile(minutesFile, 'utf8')).rejects.toThrow()
    active.add('p')
    await svc.tick()
    // 迟到的消息（transcript 里晚写入、消息时间在第 0 分钟）归到它自己的分钟
    await appendFile(f, line('late', 0) + '\n' + line('m3', 2) + '\n')
    await svc.tick()
    const rows = (await readFile(minutesFile, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { minute: string; agent: string; messages: number; output: number })
    const byMinute = new Map<string, number>()
    for (const r of rows) byMinute.set(r.minute, (byMinute.get(r.minute) ?? 0) + r.messages)
    expect([...byMinute]).toEqual([
      ['2026-11-13T09:00:00.000Z', 3],
      ['2026-11-13T09:02:00.000Z', 1]
    ])
    expect(rows.every((r) => r.agent === 'p-worker-1' && !('text' in r))).toBe(true)
  })

  it('TK-317 realtime：关闭面板期间入库的数据，之后查询能看到；改价格后金额随之变化', async () => {
    const override: { prices?: Record<string, ModelPrice> } = {}
    const now = Date.parse('2026-11-13T09:05:30Z')
    const { svc, tdir } = make({ now: () => now, prices: () => override.prices })
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 's1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-1', sessionId: 's1' }), line('m1', 1), line('m2', 4)].join('\n') + '\n')
    await svc.tick() // 面板没打开
    const rt = await svc.realtime({ range: '6h', series: 'agent' })
    expect(rt.timeline.series.map((s) => s.key)).toEqual(['p/worker-1'])
    const total = rt.timeline.series[0].points.reduce((a, p) => a + p.costUsd, 0)
    expect(total).toBeCloseTo(20, 6) // 2 条 × 1M 输出 token × $10
    expect(rt.tenMin.costUsd).toBeCloseTo(20, 6) // now=09:05:30，m1（09:01）与 m2（09:04）都在最近 10 分钟内
    override.prices = { 'claude-sonnet-5-5': { input: 3, output: 30, cacheWrite: 3.75, cacheRead: 0.3 } }
    const changed = await svc.realtime({ range: '6h', series: 'total' })
    expect(changed.timeline.series[0].points.reduce((a, p) => a + p.costUsd, 0)).toBeCloseTo(60, 6)
  })

  it('TK-326：并发的多个查询与常驻 tick 共用同一次扫描（refresh 只执行一次）', async () => {
    const { svc, tdir } = make()
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 's1.jsonl'), [JSON.stringify({ type: 'agent-name', agentName: 'p-worker-1', sessionId: 's1' }), line('m1', 0)].join('\n') + '\n')
    let scans = 0
    const orig = (svc as unknown as { scanAll: () => Promise<boolean> }).scanAll.bind(svc)
    ;(svc as unknown as { scanAll: () => Promise<boolean> }).scanAll = () => {
      scans++
      return orig()
    }
    const [s, t, tl, rt] = await Promise.all([svc.summary({ range: {} }), svc.byTask({ range: {} }), svc.timeline({ range: {}, groupBy: 'day', series: 'total' }), svc.realtime({ range: '6h', series: 'total' })])
    expect(scans).toBe(1)
    expect(s.totals.messages).toBe(1)
    expect(t.tasks).toEqual([])
    expect(tl.series).toHaveLength(1)
    expect(rt.timeline.buckets).toHaveLength(36)
    await svc.summary({ range: {} }) // 上一次结束后再查：重新扫描一次（很快）
    expect(scans).toBe(2)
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
