import { describe, expect, it } from 'vitest'
import { extractMessages, GUESS_MAX_MS, type Delivery, type MessageInput, type ReviewThreadInfo } from '../../../src/main/runStats/messages'
import type { EventKind, FlagshipEvent } from '../../../src/shared/types'

const T0 = Date.parse('2026-01-05T02:00:00.000Z')
const MIN = 60_000
const at = (min: number): number => T0 + min * MIN

let seq = 0
const ev = (min: number, actor: string, kind: EventKind, text = '', extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ({ seq: ++seq, ts: new Date(at(min)).toISOString(), actor, kind, text, ...extra })
const input = (min: number, text = '问题', extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ev(min, 'user', 'user_input', text, extra)
const routed = (min: number, inputSeq: number, to = 'demo-architect'): FlagshipEvent => ev(min, 'demo-triage', 'routed', `→ ${to}: 摘要`, { inputSeq })
const reply = (min: number, inputSeq?: number, actor = 'demo-architect'): FlagshipEvent => ev(min, actor, 'message_to_user', '答复', inputSeq === undefined ? {} : { inputSeq })
const comment = (min: number, actor: string, id: string): FlagshipEvent => ev(min, actor, 'discussion_replied', `回复讨论 ${id}`, { ref: id })

const run = (events: FlagshipEvent[], o: Partial<MessageInput> = {}): ReturnType<typeof extractMessages> => extractMessages({ project: 'demo', events, deliveries: [], threads: [], now: at(600), ...o })
const mins = (m: { repliedAt?: number; sentAt: number }): number | undefined => (m.repliedAt === undefined ? undefined : (m.repliedAt - m.sentAt) / MIN)

describe('主入口', () => {
  it('带 inputSeq 的消息 / 提问 / 回应它的讨论算答复，取第一个', () => {
    for (const kind of ['message_to_user', 'question_to_user', 'post_to_user', 'discussion_created'] as const) {
      const i = input(0)
      const out = run([i, routed(0, i.seq), ev(3, 'demo-architect', kind, '答', { inputSeq: i.seq }), reply(9, i.seq)])
      expect(mins(out[0]!), kind).toBe(3)
      expect(out[0]!.inferred).toBe(false)
    }
  })

  it('事件、转发、建任务、状态变化、app 写的消息都不算答复', () => {
    const i = input(0)
    const out = run([
      i,
      routed(1, i.seq),
      ev(2, 'demo-architect', 'task_created', '创建任务', { ref: 'TK-1', inputSeq: i.seq }),
      ev(3, 'demo-architect', 'task_updated', '追加进展', { ref: 'TK-1' }),
      ev(4, 'flagship', 'message_to_user', '自动拉起失败', { inputSeq: i.seq }),
      ev(5, 'demo-architect', 'session_status', '状态', { inputSeq: i.seq })
    ])
    expect(out[0]!.repliedAt).toBeUndefined()
    expect(out[0]!.noReply).toBeUndefined()
  })

  it('没带 inputSeq 的按收件人推测并标记；超过上限的不认', () => {
    const i = input(0)
    expect(run([i, routed(0, i.seq), reply(5)])[0]).toMatchObject({ inferred: true, repliedAt: at(5) })
    const j = input(0)
    expect(run([j, routed(0, j.seq), reply(GUESS_MAX_MS / MIN + 1)])[0]!.repliedAt).toBeUndefined()
  })

  it('转交给别的会话后，由接手会话答复', () => {
    const i = input(0)
    const out = run([i, routed(0, i.seq, 'demo-worker-1'), ev(2, 'demo-worker-1', 'routed', '→ demo-architect: 转交', { inputSeq: i.seq }), reply(7, i.seq)])
    expect(mins(out[0]!)).toBe(7)
  })

  it('移到别的项目的输入不在原项目计数', () => {
    const i = input(0)
    expect(run([i, ev(1, 'user', 'input_moved', '已移走', { inputSeq: i.seq })])).toEqual([])
  })

  it('超过 7 天没答复的不再列为未答复', () => {
    const i = input(0)
    expect(run([i], { now: at(8 * 24 * 60) })[0]!.noReply).toBe('expired')
  })
})

describe('讨论', () => {
  const created = (min: number): FlagshipEvent => ev(min, 'user', 'discussion_created', '创建讨论：合成话题', { ref: 'D-1' })

  it('新建讨论的第一条留言与之后的回复都计数；「已更新主题」与升级备注不算答复', () => {
    const events = [
      created(0),
      ev(1, 'demo-architect', 'discussion_replied', '更新讨论 D-1 的主题（v2）：改了', { ref: 'D-1' }),
      ev(2, 'demo-architect', 'discussion_replied', '讨论 D-1已由「确认」升级为「讨论」', { ref: 'D-1' }),
      ev(3, 'flagship', 'discussion_replied', '回复讨论 D-1', { ref: 'D-1' }),
      comment(6, 'demo-architect', 'D-1'),
      comment(10, 'user', 'D-1'),
      comment(14, 'demo-architect', 'D-1')
    ]
    expect(run(events).map(mins)).toEqual([6, 4])
  })

  it('同时写进主入口与讨论的只算一条', () => {
    const c = comment(0, 'user', 'D-1')
    const i = input(0, '话', { targetRef: 'D-1' })
    const out = run([c, i, comment(4, 'demo-architect', 'D-1')])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ source: 'discussion', ref: 'D-1', preview: '话' })
    expect(mins(out[0]!)).toBe(4)
  })

  it('连续几条只回一次：都算答复，历史数据里后面的标推测', () => {
    const out = run([comment(0, 'user', 'D-1'), comment(1, 'user', 'D-1'), comment(5, 'demo-architect', 'D-1')])
    expect(out.map(mins)).toEqual([5, 4])
    expect(out.map((m) => m.inferred)).toEqual([false, true])
  })

  it('有送达记录时，回复之前还没送达的不算被答复', () => {
    const deliveries: Delivery[] = [
      { at: at(0), key: 'discussion-reply:D-1:1', session: 'demo-architect' },
      { at: at(6), key: 'discussion-reply:D-1:2', session: 'demo-architect' }
    ]
    const out = run([comment(0, 'user', 'D-1'), comment(1, 'user', 'D-1'), comment(5, 'demo-architect', 'D-1'), comment(9, 'demo-architect', 'D-1')], { deliveries })
    expect(out.map(mins)).toEqual([5, 8])
    expect(out.map((m) => m.deliveredAt)).toEqual([at(0), at(6)])
  })

  it('定论 / 关闭后、只答表单超过一天的，不列为未答复', () => {
    const closed = run([comment(0, 'user', 'D-1'), ev(2, 'user', 'discussion_status', '讨论 D-1 状态变为 closed', { ref: 'D-1' })])
    expect(closed[0]!.noReply).toBe('closed')
    const form = run([comment(0, 'user', 'D-2')], { now: at(25 * 60), isFormOnly: () => true })
    expect(form[0]!.noReply).toBe('form')
    expect(run([comment(0, 'user', 'D-2')], { isFormOnly: () => true })[0]!.noReply).toBeUndefined()
  })
})

describe('任务留言与按行意见', () => {
  const c = (min: number, actor: string, n: number, to?: number): FlagshipEvent => ev(min, actor, 'task_commented', `${actor} 在 TK-1 留言 #${n}${to ? `（回复 #${to}）` : ''}`, { ref: 'TK-1' })

  it('只有对这条留言的回复算答复', () => {
    const out = run([c(0, 'user', 1), c(1, 'user', 2), c(2, 'demo-worker-1', 3), c(5, 'demo-worker-1', 4, 2)])
    expect(out.map(mins)).toEqual([undefined, 4])
  })

  it('任务结束后没回的留言不再列为未答复', () => {
    const out = run([c(0, 'user', 1), ev(3, 'flagship', 'task_updated', '更新任务 TK-1：状态 review → merged', { ref: 'TK-1' })])
    expect(out[0]!.noReply).toBe('closed')
  })

  it('按行意见看对该条意见的回复；提交时的讨论留言不重复计数', () => {
    const entry = (min: number, author: string, body: string, resolve = false): ReviewThreadInfo['entries'][number] => ({ author, at: at(min), body, resolve })
    const threads: ReviewThreadInfo[] = [
      { discussion: 'D-1', comment: 'C-1', resolved: false, entries: [entry(0, 'user', '这行不对'), entry(8, 'demo-architect', '改了')] },
      { discussion: 'D-1', comment: 'C-2', resolved: false, entries: [entry(0, 'user', '另一处')] }
    ]
    const out = run([comment(0, 'user', 'D-1')], { threads })
    expect(out.map((m) => m.source)).toEqual(['review', 'review'])
    expect(out.map(mins)).toEqual([8, undefined])
  })
})

describe('先回一句（ack）与给出结果（TK-567）', () => {
  const ack = (e: FlagshipEvent): FlagshipEvent => ({ ...e, ack: true })
  const result = (m: { resultAt?: number; sentAt: number }): number | undefined => (m.resultAt === undefined ? undefined : (m.resultAt - m.sentAt) / MIN)
  const userComment = (min: number, id: string, n: number): FlagshipEvent => ev(min, 'user', 'task_commented', `用户 在 ${id} 留言 #${n}`, { ref: id })
  const agentComment = (min: number, id: string, n: number, to: number): FlagshipEvent => ev(min, 'demo-architect', 'task_commented', `demo-architect 在 ${id} 留言 #${n}（回复 #${to}）`, { ref: id })

  it('主入口：只有 ack / ack 后给结果（可多次 ack）/ 直接给结果', () => {
    const i = input(0)
    const only = run([i, routed(0, i.seq), ack(reply(1, i.seq))])[0]!
    expect([mins(only), result(only), only.noResult]).toEqual([1, undefined, undefined])
    const then = run([i, routed(0, i.seq), ack(reply(1, i.seq)), ack(reply(5, i.seq)), reply(20, i.seq)])[0]!
    expect([mins(then), result(then)]).toEqual([1, 20])
    const direct = run([i, routed(0, i.seq), reply(3, i.seq)])[0]!
    expect([mins(direct), result(direct)]).toEqual([3, 3])
  })

  it('先回一句后建任务（以告知任务号的回复为准）或转为讨论', () => {
    const i = input(0)
    const task = run([i, ack(reply(1, i.seq)), ev(2, 'demo-architect', 'task_created', '创建任务', { ref: 'TK-1', inputSeq: i.seq }), reply(3, i.seq)])[0]!
    expect([mins(task), result(task)]).toEqual([1, 3])
    const discussion = run([i, ack(reply(1, i.seq)), ev(4, 'demo-architect', 'discussion_created', '创建讨论', { ref: 'D-1', inputSeq: i.seq })])[0]!
    expect([mins(discussion), result(discussion)]).toEqual([1, 4])
  })

  it('几条消息交错答复', () => {
    const a = input(0, '甲')
    const b = input(1, '乙')
    const out = run([a, b, ack(reply(2, a.seq)), ack(reply(3, b.seq)), reply(6, b.seq), reply(11, a.seq)])
    expect(out.map(mins)).toEqual([2, 2])
    expect(out.map(result)).toEqual([11, 5])
  })

  it('推测对应：没带 inputSeq 的 ack 之后，再推测结果；超过上限的不认', () => {
    const i = input(0)
    const out = run([i, routed(0, i.seq), ack(reply(2)), reply(8)])[0]!
    expect(out).toMatchObject({ inferred: true, resultInferred: true })
    expect([mins(out), result(out)]).toEqual([2, 8])
    const late = run([i, routed(0, i.seq), ack(reply(2)), reply(GUESS_MAX_MS / MIN + 1)])[0]!
    expect(late.resultAt).toBeUndefined()
  })

  it('带 inputSeq 回过的消息，不再用没带 inputSeq 的消息推测结果', () => {
    const i = input(0)
    expect(run([i, routed(0, i.seq), ack(reply(2, i.seq)), reply(8)])[0]!.resultAt).toBeUndefined()
  })

  it('讨论与任务留言：ack 只算第一个答复', () => {
    const d = [ev(0, 'user', 'discussion_created', '创建讨论：合成话题', { ref: 'D-1' }), ack(comment(2, 'demo-architect', 'D-1'))]
    expect([mins(run(d)[0]!), result(run(d)[0]!)]).toEqual([2, undefined])
    const done = run([...d, comment(9, 'demo-architect', 'D-1')])[0]!
    expect([mins(done), result(done)]).toEqual([2, 9])
    const t = [userComment(0, 'TK-1', 1), ack(agentComment(1, 'TK-1', 2, 1))]
    expect([mins(run(t)[0]!), result(run(t)[0]!)]).toEqual([1, undefined])
    const t2 = run([...t, agentComment(7, 'TK-1', 3, 1)])[0]!
    expect([mins(t2), result(t2)]).toEqual([1, 7])
  })

  it('只回了一句、之后讨论定论或超过 7 天：不再列为「还没给结果」', () => {
    const d = [ev(0, 'user', 'discussion_created', '创建讨论：合成话题', { ref: 'D-1' }), ack(comment(2, 'demo-architect', 'D-1')), ev(5, 'user', 'discussion_status', '讨论 D-1 状态变为 settled', { ref: 'D-1' })]
    expect(run(d)[0]!.noResult).toBe('closed')
    const i = input(0)
    expect(run([i, ack(reply(1, i.seq))], { now: at(8 * 24 * 60) })[0]!.noResult).toBe('expired')
  })

  it('没有标记的旧记录：两项相同', () => {
    const i = input(0)
    const out = run([i, routed(0, i.seq), reply(4)])[0]!
    expect(out.resultAt).toBe(out.repliedAt)
    expect(out.resultInferred).toBe(out.inferred)
  })
})

describe('时间线记录的送达与答复关系（TK-560）', () => {
  const to = (min: number, note?: string): Partial<FlagshipEvent> => ({ deliveredTo: [{ session: 'demo-architect', at: new Date(at(min)).toISOString(), ...(note ? { note } : {}) }] })

  it('讨论里的提问在主入口答复也算，送达时间取自送达记录', () => {
    const q = ev(0, 'user', 'discussion_replied', '回复讨论 D-1', { ref: 'D-1', ...to(1) })
    const out = run([q, reply(4, q.seq), comment(9, 'demo-architect', 'D-1')])[0]!
    expect(out).toMatchObject({ source: 'discussion', deliveredAt: at(1), repliedAt: at(4), inferred: false })
  })

  it('推断的：在原处答的算准，在别处答的标为推测，隔太久的不认', () => {
    const a = ev(0, 'user', 'discussion_replied', '回复讨论 D-1', { ref: 'D-1', ...to(0) })
    expect(run([a, { ...comment(3, 'demo-architect', 'D-1'), answers: { seq: a.seq, guessed: true } }])[0]).toMatchObject({ repliedAt: at(3), inferred: false })
    const b = input(0, '问题', to(0, '直接送达'))
    expect(run([b, { ...reply(3), answers: { seq: b.seq, guessed: true } }])[0]).toMatchObject({ repliedAt: at(3), inferred: true })
    const late = GUESS_MAX_MS / MIN + 1
    expect(run([b, { ...reply(late), answers: { seq: b.seq, guessed: true } }])[0]?.repliedAt).toBeUndefined()
  })

  it('已有送达记录、但推断不出对应关系的：不按时间猜', () => {
    expect(run([input(0, '问题', to(0, '直接送达')), reply(3)])[0]?.repliedAt).toBeUndefined()
  })

  it('主入口发到讨论、任务里的话只算一条，先回一句与结果分开算', () => {
    const d = input(0, '看这里', { targetRef: 'D-1', entryNo: 3, ...to(1) })
    const t = input(0, '快点', { targetRef: 'TK-1', entryNo: 2, ...to(1) })
    const out = run([
      d, t,
      ev(2, 'demo-architect', 'discussion_replied', '回复讨论 D-1', { ref: 'D-1', inputSeq: d.seq, ack: true }),
      ev(6, 'demo-architect', 'discussion_replied', '回复讨论 D-1', { ref: 'D-1', inputSeq: d.seq }),
      ev(5, 'demo-architect', 'task_commented', 'demo-architect 在 TK-1 留言 #3（回复 #2）', { ref: 'TK-1', answers: { seq: t.seq } })
    ])
    expect(out).toHaveLength(2)
    expect(out.find((m) => m.source === 'discussion')).toMatchObject({ repliedAt: at(2), resultAt: at(6), inferred: false })
    expect(out.find((m) => m.source === 'task')).toMatchObject({ repliedAt: at(5), resultAt: at(5), inferred: false })
  })

  it('@ 文件新建讨论：讨论与那条输入只算一条', () => {
    const i = input(0, '改这份', { targetRef: 'D-2', entryNo: 1, mentions: ['demo-architect'], ...to(1, '直接送达') })
    const out = run([i, ev(0, 'user', 'discussion_created', '创建讨论：文档', { ref: 'D-2' }), reply(4, i.seq)])
    expect(out).toMatchObject([{ source: 'discussion', deliveredAt: at(1), repliedAt: at(4) }])
  })
})
