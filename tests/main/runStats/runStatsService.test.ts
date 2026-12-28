import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStatsService } from '../../../src/main/runStats/runStatsService'
import { RunLogReader, RunLogWriter } from '../../../src/main/runStats/runLog'
import { RESEARCH_ACTOR } from '../../../src/shared/research'
import { ResearchStore, researchDir } from '../../../src/main/research/researchStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { ProjectConfig } from '../../../src/shared/types'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'runstats-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const project = { slug: 'demo', name: 'Demo', sessions: [{ role: 'architect' }, { role: 'worker-1', kind: 'worker', displayName: 'W-1' }] } as unknown as ProjectConfig
const service = (now: () => number): RunStatsService =>
  new RunStatsService({
    projectDir: () => root,
    listProjects: async () => [project],
    sessionName: (slug, role) => `${slug}-${role}`,
    eventLog: (dir) => new EventLog(dir),
    discussionBody: async () => undefined,
    now
  })
const query = { granularity: 'day' as const, days: 7, excludeInferred: false, deductSleep: true }

describe('RunLog', () => {
  it('只记忙闲切换与消息送达；增量读取；重启后接着读', async () => {
    let t = 1000
    const w = new RunLogWriter(root, () => t++)
    const r = new RunLogReader(root)
    await w.start()
    await w.sessions([{ name: 'demo-architect', status: 'busy' }])
    await w.sessions([{ name: 'demo-architect', status: 'busy' }])
    await w.delivered('demo-architect', 'input:3')
    await w.delivered('demo-architect', 'memory-updated')
    await r.refresh()
    expect(r.busy).toHaveLength(2)
    expect(r.deliveries.map((d) => d.key)).toEqual(['input:3'])
    await new RunLogWriter(root, () => t++).start()
    await r.refresh()
    expect(r.busy).toHaveLength(3)
  })
})

describe('RunStatsService', () => {
  it('从事件与审查记录算出结果，新增事件增量生效，app 重启后结果一致', async () => {
    const events = new EventLog(root)
    const input = await events.append({ actor: 'user', kind: 'user_input', text: '合成问题' })
    const review = join(root, 'discussions', 'D-1', 'review')
    await mkdir(review, { recursive: true })
    await writeFile(join(review, 'review.json'), JSON.stringify({ threads: [{ id: 'C-1', resolved: false, entries: [{ author: 'user', at: new Date().toISOString(), body: '合成意见' }] }] }))
    const svc = service(() => Date.now() + 1000)
    const first = await svc.compute(query)
    expect(first.latency.messages).toBe(2)
    expect(first.latency.unanswered).toHaveLength(2)
    expect(first.architect.since).toBeUndefined()

    await events.append({ actor: 'demo-architect', kind: 'message_to_user', text: '答', inputSeq: input.seq })
    const second = await svc.compute(query)
    expect(second.latency.total.count).toBe(1)
    expect(second.latency.unanswered).toHaveLength(1)
    const restarted = await service(() => Date.now() + 1000).compute(query)
    expect(restarted.latency.total).toEqual(second.latency.total)
    expect((await svc.compute({ ...query, projects: ['other'] })).latency.messages).toBe(0)
  })

  it('调研：次数、耗时中位数、失败次数；助手直接给用户的结果算「给出结果」，没查成的先行答复不算', async () => {
    const events = new EventLog(root)
    const at = Date.now()
    const a = await events.append({ actor: 'user', kind: 'user_input', text: '合成问题一' })
    const b = await events.append({ actor: 'user', kind: 'user_input', text: '合成问题二' })
    await events.append({ actor: RESEARCH_ACTOR, kind: 'message_to_user', text: '结果', inputSeq: a.seq })
    await events.append({ actor: RESEARCH_ACTOR, kind: 'message_to_user', text: '没查成', inputSeq: b.seq, ack: true })
    const store = new ResearchStore(researchDir(root))
    for (const [status, ms] of [['done', 60_000], ['done', 120_000], ['done', 240_000], ['failed', 1000], ['cancelled', 1000]] as const) {
      const r = await store.create({ question: 'q', createdAt: new Date(at - ms).toISOString() })
      await store.update(r.id, (x) => void Object.assign(x, { status, finishedAt: new Date(at).toISOString() }))
    }
    const out = await service(() => Date.now() + 1000).compute(query)
    expect(out.research).toMatchObject({ count: 5, failed: 1, cancelled: 1, done: { count: 3, medianMs: 120_000 } })
    expect(out.latency.total.count).toBe(2)
    expect(out.latency.result.count).toBe(1)
  })
})
