import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TimelineLinks } from '../../../src/main/project/timelineLinks'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { TRIAGE_NOTE, type TimelineDb } from '../../../src/main/store/timeline/timelineDb'
import type { FlagshipEvent } from '../../../src/shared/types'
import { unhandledUserComments } from '@flagship/board-core'
import { enableTimeline } from '../../helpers/timelineBackend'

/** 送达 → 会话随后的动作：没有传 inputSeq 时的来源与答复关系。 */
const ARCH = 'demo-architect'
const WORKER = 'demo-worker-1'
let dir: string
let events: EventLog
let board: BoardStore
let links: TimelineLinks
let clock: number
let pushed: FlagshipEvent[]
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
  pushed = []
  links = new TimelineLinks({
    timeline: () => events.timeline(),
    collect: async () => {
      for (const f of late.splice(0)) await f()
    },
    sessions: () => new Set([ARCH, WORKER]),
    now: () => (clock += 1000),
    updated: (e) => void pushed.push(e),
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

  it('一轮里又收到一条：分不清是哪条，留空；做完一轮之后收到的重新算', async () => {
    const a = await input('第一件')
    const t1 = await task(ARCH)
    const b = await input('第二件')
    await task(ARCH)
    const reply = await events.append({ actor: ARCH, kind: 'message_to_user', text: '好了' })
    expect([roles(a), roles(b), roles(reply.seq)]).toEqual([{ [t1.id]: 'origin' }, {}, {}])
    links.idle(ARCH)
    const c = await input('第三件')
    const t3 = await task(ARCH)
    expect([roles(b), roles(c)]).toEqual([{}, { [t3.id]: 'origin' }])
  })

  it('闲下来之后没有收到新的：接着算上一轮的', async () => {
    const a = await input('做一下')
    links.idle(ARCH)
    const t = await task(ARCH)
    expect(roles(a)).toEqual({ [t.id]: 'origin' })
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

describe('读到的事件带送达记录和答复关系', () => {
  const at = async (seq: number): Promise<FlagshipEvent | undefined> => (await events.list()).find((e) => e.seq === seq)

  it('送达后马上更新，并通知界面；交给 triage 的不算', async () => {
    const e = await events.append({ actor: 'user', kind: 'user_input', text: '在吗' })
    links.delivered('demo-triage', `input:${e.seq}`, TRIAGE_NOTE)
    expect((await at(e.seq))?.deliveredTo).toBeUndefined()
    links.delivered(ARCH, `input:${e.seq}`, '直接送达')
    expect((await at(e.seq))?.deliveredTo).toEqual([{ session: ARCH, at: expect.any(String), note: '直接送达' }])
    expect(pushed.map((x) => x.seq)).toEqual([e.seq])
    // 重新打开后一样
    const before = await events.list()
    events.close()
    expect(await events.list()).toEqual(before)
  })

  it('没传 inputSeq 的答复：带上推断的关系；传了的以它为准', async () => {
    const u = await input('在吗')
    const guessed = await events.append({ actor: ARCH, kind: 'message_to_user', text: '在' })
    const given = await events.append({ actor: ARCH, kind: 'message_to_user', text: '在', inputSeq: u })
    expect(guessed.answers).toEqual({ seq: u, guessed: true })
    expect(given.answers).toBeUndefined()
  })

  it('转交来的输入：收到的就是那条', async () => {
    const u = await input('查一下', WORKER)
    links.delivered(ARCH, `handoff:${u}:worker-1:architect`)
    expect((await events.append({ actor: ARCH, kind: 'message_to_user', text: '好' })).answers).toEqual({ seq: u, guessed: true })
  })

  it('讨论回复带 inputSeq：答复的是那一条，跟着它归属', async () => {
    const u = await input('做一下')
    const d = await board.createDiscussion({ title: '一', body: '主题', createdBy: 'flagship-app', needsUser: false })
    await board.replyDiscussion(d.id, ARCH, '先看看', undefined, { inputSeq: u, ack: true })
    const t = await board.createTask({ title: 'x', body: '', priority: 'P1', level: 3, createdBy: ARCH, inputSeq: u })
    expect(await at(await last() - 1)).toMatchObject({ kind: 'discussion_replied', inputSeq: u, ack: true })
    expect(roles((await last()) - 1)).toEqual({ [d.id]: 'posted', [t.id]: 'origin' })
  })

  it('任务留言：给 inputSeq 等同于回复那条留言；推断出来的不算已回复', async () => {
    const t = await task('user')
    const ask = await board.addComment(t.id, 'user', '改一下')
    links.delivered(ARCH, `input:${ask.seq}`)
    await board.addComment(t.id, ARCH, '看到了')
    expect(unhandledUserComments((await board.getTask(t.id)).comments).map((c) => c.n)).toEqual([1])
    const { comment } = await board.addComment(t.id, ARCH, '改好了', { inputSeq: ask.seq })
    expect(comment.replyTo).toBe(1)
    expect(unhandledUserComments((await board.getTask(t.id)).comments)).toEqual([])
  })
})

it('主入口发到讨论、任务里的话只存一条，两边都能读到', async () => {
  const d = await board.createDiscussion({ title: '一', body: '主题', createdBy: ARCH, needsUser: false })
  await board.replyDiscussion(d.id, ARCH, '第一条')
  const image = { n: 1, path: '/repo/a.png', mime: 'image/png' }
  let seq = 0
  await board.replyDiscussion(d.id, 'user', `@${d.id} 看这里\n\n![图](a.png)`, undefined, { answerIfNeedsUser: true, input: { text: `@${d.id} 看这里`, attachments: [image], viaMention: true }, onSaved: (n) => (seq = n) })
  const mine = (await events.list()).filter((e) => e.actor === 'user')
  expect(mine).toEqual([expect.objectContaining({ seq, kind: 'user_input', text: `@${d.id} 看这里`, targetRef: d.id, viaMention: true, entryNo: 2, attachments: [image] })])
  expect(db().objectsOf(seq)).toEqual([{ object: d.id, role: 'mention', no: 2 }])
  expect((await board.getDiscussion(d.id)).body).toContain('看这里\n\n![图](a.png)')
  const t = await task(ARCH)
  const c = await board.addComment(t.id, 'user', '快点', { input: { text: '快点' } })
  expect((await events.list()).at(-1)).toMatchObject({ seq: c.seq, kind: 'user_input', targetRef: t.id, entryNo: 1 })
  expect((await board.getTask(t.id)).comments).toMatchObject([{ n: 1, author: 'user', body: '快点' }])
  // 读讨论时不会在「相关对话」里再列一遍
  expect(db().relatedMessages(d.id)).toEqual([])
})
