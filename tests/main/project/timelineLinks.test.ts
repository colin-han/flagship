import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TimelineLinks } from '../../../src/main/project/timelineLinks'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { TimelineDb } from '../../../src/main/store/timeline/timelineDb'
import { enableTimeline } from '../../helpers/timelineBackend'

/** 送达 → 会话随后的动作：没有传 inputSeq 时的来源与答复关系。 */
const ARCH = 'demo-architect'
const WORKER = 'demo-worker-1'
let dir: string
let events: EventLog
let board: BoardStore
let links: TimelineLinks
let clock: number
/** collect 时才读到的 agent 消息 */
let late: Array<() => Promise<unknown>>
const db = (): TimelineDb => events.timeline() as TimelineDb

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'links-'))
  enableTimeline(dir)
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
  clock = Date.parse('2026-01-01T00:00:00.000Z')
  late = []
  links = new TimelineLinks({
    timeline: () => events.timeline(),
    collect: async () => {
      for (const f of late.splice(0)) await f()
    },
    sessions: () => new Set([ARCH, WORKER]),
    now: () => (clock += 1000),
    log: (m) => {
      throw new Error(m)
    }
  })
  events.enrich = (items) => links.enrich(items)
})
afterEach(async () => {
  events.close()
  await rm(dir, { recursive: true, force: true })
})

const input = async (text: string, to = ARCH): Promise<number> => {
  const e = await events.append({ actor: 'user', kind: 'user_input', text })
  links.delivered(to, `input:${e.seq}`)
  return e.seq
}
const task = (by: string): Promise<{ id: string }> => board.createTask({ title: 'x', body: '', priority: 'P1', level: 3, createdBy: by })
const roles = (seq: number): Record<string, string> => Object.fromEntries(db().objectsOf(seq).map((o) => [o.object, o.role]))
const last = async (): Promise<number> => (await events.list()).at(-1)?.seq as number

describe('没有传 inputSeq', () => {
  it('建任务、再回复：都接到这一轮的用户请求上', async () => {
    const u = await input('做一下')
    const t = await task(ARCH)
    const reply = await events.append({ actor: ARCH, kind: 'message_to_user', text: '建好了' })
    expect(roles(u)).toEqual({ [t.id]: 'origin' })
    expect(roles(reply.seq)).toEqual({ [t.id]: 'origin' })
    // 事件本身不带推断出来的编号
    expect(reply.inputSeq).toBeUndefined()
  })

  it('一轮里先后收到两条：按收到的先后各算各的', async () => {
    const a = await input('第一件')
    const t1 = await task(ARCH)
    const b = await input('第二件')
    const t2 = await task(ARCH)
    expect([roles(a), roles(b)]).toEqual([{ [t1.id]: 'origin' }, { [t2.id]: 'origin' }])
  })

  it('讨论里的请求：在讨论里回复算答复；在别的讨论里说话不算', async () => {
    const mk = (title: string): Promise<{ id: string }> => board.createDiscussion({ title, body: '主题', createdBy: 'flagship-app', needsUser: false })
    const [d1, d2] = [await mk('一'), await mk('二')]
    await board.replyDiscussion(d1.id, 'user', '先建个任务')
    const u = await last()
    links.delivered(ARCH, `discussion-reply:${d1.id}:1`)
    const t = await task(ARCH)
    await board.replyDiscussion(d1.id, ARCH, '已建')
    const here = await last()
    await board.replyDiscussion(d2.id, ARCH, '顺便说一句')
    const there = await last()
    expect(roles(u)).toEqual({ [d1.id]: 'posted', [t.id]: 'origin' })
    expect(roles(here)).toEqual({ [d1.id]: 'posted', [t.id]: 'origin' })
    expect(roles(there)).toEqual({ [d2.id]: 'posted' })
  })

  it('隔着别的 agent：建任务前先把刚发来的消息读进来', async () => {
    const u = await input('查一下')
    const sentAt = new Date((clock += 1000)).toISOString()
    late.push(() => events.append({ actor: ARCH, kind: 'agent_message', text: '请查', to: WORKER }, { cause: u, delivered: [{ session: WORKER, at: sentAt }] }))
    const t = await task(WORKER)
    expect(roles(u)).toEqual({ [t.id]: 'origin' })
  })

  it('triage 转发来的用户消息，答复的是用户那条', async () => {
    const u = await input('在吗', 'demo-triage')
    await events.append({ actor: 'demo-triage', kind: 'agent_message', text: `[input #${u}]\n用户消息：在吗`, to: ARCH }, { delivered: [{ session: ARCH, at: new Date((clock += 1000)).toISOString() }] })
    await events.append({ actor: ARCH, kind: 'message_to_user', text: '在' })
    const t = await task(ARCH)
    expect(roles(await last() - 1)).toEqual({ [t.id]: 'origin' })
  })

  it('收到对不上的 app 通知之后，不再算到更早的用户消息上', async () => {
    const u = await input('做一下')
    links.delivered(ARCH, 'login-recovered')
    await task(ARCH)
    expect(roles(u)).toEqual({})
  })
})

it('明确传了 inputSeq 的以它为准', async () => {
  const a = await input('第一件')
  const b = await input('第二件')
  const t = await board.createTask({ title: 'x', body: '', priority: 'P1', level: 3, createdBy: ARCH, inputSeq: a })
  expect([roles(a), roles(b)]).toEqual([{ [t.id]: 'origin' }, {}])
})

it('排队和送达分别记时间', async () => {
  const e = await events.append({ actor: 'user', kind: 'user_input', text: '在吗' })
  links.queued(ARCH, `input:${e.seq}`)
  expect(db().deliveries(e.seq)[0]).toMatchObject({ session: ARCH, state: 'queued' })
  links.delivered(ARCH, `input:${e.seq}`)
  const d = db().deliveries(e.seq)[0]
  expect(d?.state).toBe('delivered')
  expect((d?.deliveredAt ?? '') > (d?.queuedAt ?? '')).toBe(true)
})
