import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentMessageCollector, type TranscriptRef } from '../../../src/main/project/agentMessages'
import { triggerOf } from '../../../src/main/project/timelineLinks'
import { TimelineDb } from '../../../src/main/store/timeline/timelineDb'

let dir: string
let db: TimelineDb
let refs: TranscriptRef[]
let sessions: string[]
const START = Date.parse('2026-01-01T00:00:00.000Z')
const at = (min: number): string => new Date(START + min * 60_000).toISOString()
const file = (id: string): string => join(dir, `${id}.jsonl`)

const use = (id: string, to: string, message: string, min: number): string =>
  JSON.stringify({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to, message } }] } }) + '\n'
const result = (id: string, success = true): string =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] }, toolUseResult: { success } }) + '\n'
const sent = (id: string, to: string, message: string, min: number): string => use(id, to, message, min) + result(id)

/** 每次新建都相当于重启 app：内存状态清空，只剩数据库里的位置。 */
const collector = (): AgentMessageCollector =>
  new AgentMessageCollector({
    timeline: () => db,
    commit: async (items) => db.commit(items),
    transcripts: async () => refs,
    locate: async (_cwd, id) => file(id),
    sessions: () => new Set(sessions),
    resolve: (to) => (to === 'W-1' || to === '小王' ? 'demo-worker-1' : undefined),
    now: () => START,
    log: (m) => {
      throw new Error(m)
    }
  })
const messages = (): string[] => db.events().filter((e) => e.kind === 'agent_message').map((e) => `${e.actor}→${e.to}: ${e.text}`)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agent-messages-'))
  db = TimelineDb.create(join(dir, 'timeline.db'))
  refs = [{ session: 'demo-architect', sessionId: 'a1', cwd: '/repo' }]
  sessions = ['demo-architect', 'demo-worker-1']
})
afterEach(async () => {
  db.close()
  await rm(dir, { recursive: true, force: true })
})

describe('agent 之间的消息', () => {
  it('只记发给本项目会话、发送成功、升级之后的', async () => {
    await writeFile(file('a1'), sent('t0', 'demo-worker-1', '升级前的', -5) + sent('t1', 'demo-worker-1', '请看任务', 1) + sent('t2', 'other-architect', '别的项目', 2) + use('t3', 'demo-worker-1', '没送到', 3) + result('t3', false))
    await collector().collect()
    expect(messages()).toEqual(['demo-architect→demo-worker-1: 请看任务'])
  })

  it('收件人写成编号、显示名或带后缀：都认得，记成会话名', async () => {
    await writeFile(file('a1'), sent('t1', 'W-1', '一', 1) + sent('t2', '小王', '二', 2) + sent('t3', 'demo-worker-1 [ab12]', '三', 3) + sent('t4', 'other-worker-1 [cd34]', '别的项目', 4))
    await collector().collect()
    expect(messages()).toEqual(['一', '二', '三'].map((x) => `demo-architect→demo-worker-1: ${x}`))
  })

  it('读到时收件人已经移除：照样记下', async () => {
    await writeFile(file('a1'), '')
    await collector().collect()
    sessions = ['demo-architect']
    await appendFile(file('a1'), sent('t1', 'demo-worker-1', '一', 1))
    await collector().collect()
    expect(messages()).toHaveLength(1)
  })

  it('重启后接着读：不重复、不遗漏；停在发送与结果之间也不丢', async () => {
    await writeFile(file('a1'), sent('t1', 'demo-worker-1', '一', 1) + use('t2', 'demo-worker-1', '二', 2))
    await collector().collect()
    expect(messages()).toHaveLength(1)
    await appendFile(file('a1'), result('t2') + sent('t3', 'demo-worker-1', '三', 3))
    const c = collector()
    await c.collect()
    await c.collect()
    await collector().collect()
    expect(messages().map((m) => m.at(-1))).toEqual(['一', '二', '三'])
  })

  it('恢复会话把旧内容复制到新文件：不重复', async () => {
    await writeFile(file('a1'), sent('t1', 'demo-worker-1', '一', 1))
    await collector().collect()
    await writeFile(file('a2'), sent('t1', 'demo-worker-1', '一', 1) + sent('t2', 'demo-worker-1', '二', 2))
    refs.push({ session: 'demo-architect', sessionId: 'a2', cwd: '/repo' })
    await collector().collect()
    expect(messages()).toHaveLength(2)
  })

  it('记录文件还没有的，隔一会儿再找，不是每次都找', async () => {
    let now = START
    let tries = 0
    const c = new AgentMessageCollector({
      timeline: () => db,
      commit: async (items) => db.commit(items),
      transcripts: async () => refs,
      locate: async () => (tries++, tries > 1 ? file('a1') : undefined),
      sessions: () => new Set(['demo-worker-1']),
      now: () => now,
      log: () => undefined
    })
    await writeFile(file('a1'), sent('t1', 'demo-worker-1', '一', 1))
    await c.collect()
    await c.collect()
    expect(tries).toBe(1)
    now += 30_000
    await c.collect()
    expect(messages()).toHaveLength(1)
  })

  it('接上来源：收件人据此建的任务追溯到用户请求', async () => {
    const request = db.commit([{ event: { actor: 'user', kind: 'user_input', text: '查一下' } }]).seqs[0] as number
    db.recordDelivery({ seq: request, session: 'demo-architect', state: 'delivered', at: at(1) })
    await writeFile(file('a1'), sent('t1', 'demo-worker-1', '请查', 2))
    await collector().collect()
    const trigger = triggerOf(db, 'demo-worker-1', at(3)) as number
    expect(db.events().find((e) => e.seq === trigger)?.kind).toBe('agent_message')
    expect(db.originOf(trigger)).toBe(request)
  })
})

describe('这一轮由哪条触发', () => {
  it('同一轮收到两条就留空；闲下来之后收到的重新算；来了对不上的通知也留空', () => {
    const [a, b] = ['一', '二'].map((text) => db.commit([{ event: { actor: 'user', kind: 'user_input', text } }]).seqs[0] as number)
    db.recordDelivery({ seq: a as number, session: 's', state: 'delivered', at: at(1) })
    db.recordDelivery({ seq: b as number, session: 's', state: 'delivered', at: at(2) })
    const now = (min: number): number | undefined => triggerOf(db, 's', at(min))
    expect([now(0), now(1), now(3)]).toEqual([undefined, a, undefined])
    db.noteIdle('s', at(1.5))
    expect([now(1), now(3)]).toEqual([a, b])
    db.noteOtherTurn('s', at(4))
    expect([now(3), now(5)]).toEqual([b, undefined])
  })
})
