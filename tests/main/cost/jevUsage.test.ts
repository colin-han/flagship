import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CostService } from '../../../src/main/cost/costService'
import { activityUsageFile, researchUsageFile, reviewUsageFile, appendActivityUsage } from '../../../src/main/cost/activityUsage'
import { appendJevUsage, evalUsageFile, jevEntriesToRecords, readJevUsage, triageUsageFile, withUsageRecording, type JevCallInfo, type JevUsageEntry } from '../../../src/main/cost/jevUsage'
import { JevError, JEV_MODEL, type RouteAnswer, type Router } from '../../../src/main/project/jevRouter'
import { routeWithJev, type JevRouteOutcome } from '../../../src/main/project/jevTriage'
import { ACTIVITY_ROLE, JEV_EVAL_ROLE, JEV_TRIAGE_ROLE, RESEARCH_ROLE, REVIEW_ROLE, UNATTRIBUTED_SLUG, type ModelPrice } from '../../../src/shared/cost'
import type { ProjectConfig } from '../../../src/shared/types'

/** Jev 调用记账（TK-485）：记录读写、路由 / 评测的成功 / 出错 / 超时、成本服务汇总 / 时间线 / 实时。 */

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fs-jevusage-'))
})
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

const NOW = Date.parse('2026-12-09T10:05:00Z')
const iso = (minAgo: number): string => new Date(NOW - minAgo * 60_000).toISOString()
const entry = (over: Partial<JevUsageEntry> = {}): JevUsageEntry => ({ t: iso(1), purpose: 'triage', slug: 'p', model: JEV_MODEL, inputTokens: 1_000_000, costUsd: 0.042, result: 'direct', inputSeq: 1, ...over })

const cfg: ProjectConfig = { slug: 'p', name: 'P', repoPath: '/repo/p', mainBranch: 'develop', goal: 'g', worktreeRoot: '/repo/p-worktrees', sessions: [{ role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'e' }] }

function mkSvc(prices?: Record<string, ModelPrice>): CostService {
  return new CostService({
    dataDir: join(root, 'data'),
    projectDir: (s) => join(root, 'data', 'projects', s),
    listProjects: async () => [cfg],
    sessionName: (s, r) => `${s}-${r}`,
    events: async () => [],
    tasks: async () => [],
    claudeProjectsDir: join(root, 'claude'),
    sessionCwds: () => [],
    now: () => NOW,
    ...(prices ? { prices: () => prices } : {})
  })
}

const answer = (over: Partial<RouteAnswer> = {}): RouteAnswer => ({ recipient: 'a', confidence: 0.95, inputTokens: 120, costUsd: 0.00005, ...over }) as RouteAnswer
const fake = (fn: () => Promise<RouteAnswer>): Router => ({ id: 'jev', route: fn })
const ctx = { roster: [{ name: 'a', duty: 'd' }], recent: [], board: [] }

describe('记录读写', () => {
  it('追加后可读回；截断行与非法行被忽略', async () => {
    const f = triageUsageFile(join(root, 'proj'))
    await appendJevUsage(f, entry())
    await appendJevUsage(f, entry({ result: 'fallback', reason: '超时', inputTokens: 0 }))
    await writeFile(f, `${(await import('node:fs/promises').then((m) => m.readFile(f, 'utf8')))}{"t":\nnot json\n`)
    const all = await readJevUsage(f)
    expect(all.map((e) => e.result)).toEqual(['direct', 'fallback'])
  })

  it('写入失败只记日志、不抛错（路径的父级是文件）', async () => {
    const blocker = join(root, 'blocker')
    await writeFile(blocker, 'x')
    await expect(appendJevUsage(join(blocker, 'jev-usage.jsonl'), entry())).resolves.toBeUndefined()
  })

  it('转成用量记录：输出与缓存为 0', () => {
    const [r] = jevEntriesToRecords([entry({ inputTokens: 42 })])
    expect(r).toMatchObject({ i: 42, o: 0, cw: 0, cr: 0, m: JEV_MODEL })
  })
})

describe('分诊记账（routeWithJev.onUsage）', () => {
  const run = async (router: Router, over: { timeout?: boolean; onUsage?: (u: JevCallInfo, o: JevRouteOutcome) => void } = {}): Promise<{ outcome: JevRouteOutcome; calls: Array<{ u: JevCallInfo; o: JevRouteOutcome }> }> => {
    const calls: Array<{ u: JevCallInfo; o: JevRouteOutcome }> = []
    let fire: () => void = () => undefined
    const p = routeWithJev(
      {
        router,
        threshold: 0.9,
        timeoutMs: 5000,
        schedule: (fn) => {
          fire = fn
          return () => undefined
        },
        onUsage: over.onUsage ?? ((u, o) => void calls.push({ u, o }))
      },
      { text: 'hi' },
      ctx
    )
    if (over.timeout) fire()
    return { outcome: await p, calls }
  }

  it('成功直投：记 token 与费用', async () => {
    const { outcome, calls } = await run(fake(async () => answer()))
    expect(outcome.kind).toBe('direct')
    expect(calls).toHaveLength(1)
    expect(calls[0].u).toMatchObject({ inputTokens: 120, ok: true })
    expect(calls[0].o.kind).toBe('direct')
  })

  it('低置信度回落：仍记 token', async () => {
    const { calls } = await run(fake(async () => answer({ confidence: 0.1 })))
    expect(calls[0].u.inputTokens).toBe(120)
    expect(calls[0].o.kind).toBe('fallback')
  })

  it('接口出错：记 0 token（带 usage 的错误记 usage）', async () => {
    const a = await run(fake(async () => Promise.reject(new JevError('Jev 返回 500', 500))))
    expect(a.calls[0].u).toMatchObject({ inputTokens: 0, ok: false })
    const b = await run(fake(async () => Promise.reject(new JevError('响应缺少 answers', 200, 77))))
    expect(b.calls[0].u.inputTokens).toBe(77)
  })

  it('超时：调用仍计一次，0 token', async () => {
    const { outcome, calls } = await run(fake(() => new Promise<RouteAnswer>(() => undefined)), { timeout: true })
    expect(outcome).toMatchObject({ kind: 'fallback' })
    expect(calls).toHaveLength(1)
    expect(calls[0].u.inputTokens).toBe(0)
  })

  it('记账函数抛错 / 拒绝不影响路由结果', async () => {
    const a = await run(fake(async () => answer()), {
      onUsage: () => {
        throw new Error('磁盘满')
      }
    })
    expect(a.outcome.kind).toBe('direct')
    const b = await run(fake(async () => answer()), { onUsage: () => Promise.reject(new Error('x')) as unknown as void })
    expect(b.outcome.kind).toBe('direct')
  })
})

describe('评测记账（withUsageRecording）', () => {
  it('成功与出错各回报一次，原结果 / 错误透传', async () => {
    const infos: JevCallInfo[] = []
    let n = 0
    const r = withUsageRecording(
      fake(async () => {
        if (n++ === 0) return answer()
        throw new JevError('Jev 返回 429', 429)
      }),
      (u) => void infos.push(u)
    )
    expect((await r.route({ text: 'x' }, ctx)).inputTokens).toBe(120)
    await expect(r.route({ text: 'x' }, ctx)).rejects.toThrow('429')
    expect(infos.map((i) => [i.ok, i.inputTokens])).toEqual([
      [true, 120],
      [false, 0]
    ])
  })

  it('回报函数抛错不影响结果', async () => {
    const r = withUsageRecording(fake(async () => answer()), () => {
      throw new Error('x')
    })
    await expect(r.route({ text: 'x' }, ctx)).resolves.toMatchObject({ recipient: 'a' })
  })
})

describe('成本服务包含 Jev', () => {
  async function seed(): Promise<void> {
    await appendJevUsage(triageUsageFile(join(root, 'data', 'projects', 'p')), entry({ inputTokens: 1_000_000 }))
    await appendJevUsage(triageUsageFile(join(root, 'data', 'projects', 'p')), entry({ result: 'fallback', reason: '超时', inputTokens: 0 }))
    await mkdir(join(root, 'data', 'cost'), { recursive: true })
    await appendJevUsage(evalUsageFile(join(root, 'data')), entry({ purpose: 'eval', slug: undefined, result: 'ok', inputTokens: 2_000_000 }))
  }

  it('summary：分诊归项目的「Jev（分诊）」，评测归「未归属」的「Jev（评测）」，总计含 Jev', async () => {
    await seed()
    const s = await mkSvc().summary({ range: {} })
    const p = s.projects.find((x) => x.slug === 'p')
    const triage = p?.agents.find((a) => a.role === JEV_TRIAGE_ROLE)
    expect(triage?.totals.messages).toBe(2)
    expect(triage?.totals.tokens).toMatchObject({ input: 1_000_000, output: 0 })
    expect(triage?.totals.costUsd).toBeCloseTo(0.042, 6)
    const un = s.projects.find((x) => x.slug === UNATTRIBUTED_SLUG)
    const ev = un?.agents.find((a) => a.role === JEV_EVAL_ROLE)
    expect(ev?.totals.costUsd).toBeCloseTo(0.084, 6)
    expect(ev?.totals.messages).toBe(1)
    expect(s.totals.costUsd).toBeCloseTo(0.126, 6)
    expect(s.totals.providers.jev?.messages).toBe(3)
  })

  it('指定项目时不含评测（评测不属于任何项目）', async () => {
    await seed()
    const s = await mkSvc().summary({ range: {}, projects: ['p'] })
    expect(s.projects.map((x) => x.slug)).toEqual(['p'])
    expect(s.totals.costUsd).toBeCloseTo(0.042, 6)
  })

  it('price override：costPrices 里按 jev-latest 覆盖', async () => {
    await seed()
    const s = await mkSvc({ [JEV_MODEL]: { input: 1, output: 0, cacheWrite: 0, cacheRead: 0 } }).summary({ range: {} })
    expect(s.totals.costUsd).toBeCloseTo(3, 6)
  })

  it('timeline：按项目 / agent 系列都有 Jev 点', async () => {
    await seed()
    const t = await mkSvc().timeline({ range: {}, groupBy: 'day', series: 'agent' })
    expect(t.series.map((x) => x.label)).toContain(`P / ${JEV_TRIAGE_ROLE}`)
    expect(t.series.map((x) => x.label)).toContain(`未归属 / ${JEV_EVAL_ROLE}`)
    const total = await mkSvc().timeline({ range: {}, groupBy: 'day', series: 'total' })
    expect(total.series[0].points.reduce((a, p) => a + p.costUsd, 0)).toBeCloseTo(0.126, 6)
  })

  it('realtime：最近 10 分钟含 Jev 的费用与 token', async () => {
    await seed()
    const r = await mkSvc().realtime({ range: '6h', series: 'agent' }, )
    expect(r.tenMin.costUsd).toBeCloseTo(0.126, 6)
    expect(r.tenMin.tokens).toBe(3_000_000)
    expect(r.timeline.series.map((x) => x.label)).toContain(`P / ${JEV_TRIAGE_ROLE}`)
  })
})

describe('活动总结记账（TK-540）', () => {
  it('单独记在「活动总结」名下并归到项目', async () => {
    await appendActivityUsage(activityUsageFile(join(root, 'data', 'projects', 'p')), { t: iso(1), model: 'claude-haiku-4-5', inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 })
    const svc = mkSvc()
    const json = JSON.stringify(await svc.summary({ range: {} }))
    expect(json).toContain(ACTIVITY_ROLE)
    expect(JSON.stringify(await svc.realtime({ range: '6h', series: 'agent' }))).toContain(ACTIVITY_ROLE)
  })
})

describe('一次性审查记账（TK-556）', () => {
  it('单独记在「审查」名下，与活动总结分开', async () => {
    const dir = join(root, 'data', 'projects', 'p')
    await appendActivityUsage(reviewUsageFile(dir), { t: iso(1), model: 'claude-sonnet-4-5', inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 })
    const svc = mkSvc()
    for (const out of [await svc.summary({ range: {} }), await svc.realtime({ range: '6h', series: 'agent' })]) {
      expect(JSON.stringify(out)).toContain(REVIEW_ROLE)
      expect(JSON.stringify(out)).not.toContain(ACTIVITY_ROLE)
    }
  })
})

describe('调研助手记账', () => {
  it('单独记在「调研」名下；知道来源的记到那个讨论或任务上，不按时间推断', async () => {
    const dir = join(root, 'data', 'projects', 'p')
    const entry = { t: iso(1), model: 'claude-sonnet-4-5', inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 }
    await appendActivityUsage(researchUsageFile(dir), { ...entry, ref: 'D-7' })
    await appendActivityUsage(researchUsageFile(dir), entry)
    const svc = mkSvc()
    for (const out of [await svc.summary({ range: {} }), await svc.realtime({ range: '6h', series: 'agent' })]) {
      expect(JSON.stringify(out)).toContain(RESEARCH_ROLE)
      expect(JSON.stringify(out)).not.toContain(REVIEW_ROLE)
    }
    const { tasks } = await svc.byTask({ range: {} })
    expect(tasks.map((t) => [t.id, t.byAgent.map((a) => a.role)])).toEqual([['D-7', [RESEARCH_ROLE]]])
  })
})
