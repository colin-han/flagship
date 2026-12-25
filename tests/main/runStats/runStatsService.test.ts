import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStatsService } from '../../../src/main/runStats/runStatsService'
import { RunLogReader, RunLogWriter } from '../../../src/main/runStats/runLog'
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
})
