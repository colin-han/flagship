import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TimelineDb, type NewItem } from '../../../../src/main/store/timeline/timelineDb'

/** 消息归属与来源追溯（docs/requirements/unified-timeline.md §3、§5）。 */
let dir: string
let db: TimelineDb
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ownership-'))
  db = TimelineDb.create(join(dir, 'timeline.db'))
})
afterEach(async () => {
  db.close()
  await rm(dir, { recursive: true, force: true })
})

const add = (it: NewItem): number => db.commit([it]).seqs[0] as number
const user = (text: string, more: Partial<NewItem> & { targetRef?: string; viaMention?: true } = {}): number => {
  const { targetRef, viaMention, ...rest } = more
  return add({ event: { actor: 'user', kind: 'user_input', text, ...(targetRef ? { targetRef } : {}), ...(viaMention ? { viaMention } : {}) }, ...rest })
}
const say = (actor: string, text: string, replyTo?: number): number => add({ event: { actor, kind: 'message_to_user', text, ...(replyTo !== undefined ? { inputSeq: replyTo } : {}) } })
const create = (id: string, cause?: number, actor = 'demo-architect'): number =>
  add({ event: { actor, kind: id.startsWith('D-') ? 'discussion_created' : id.startsWith('S-') ? 'scheduler_created' : 'task_created', ref: id, text: `创建 ${id}`, ...(cause !== undefined ? { inputSeq: cause } : {}) } })
const roles = (seq: number): Record<string, string> => Object.fromEntries(db.objectsOf(seq).map((o) => [o.object, o.role]))

describe('一条消息属于谁', () => {
  it('mention：用户输入了 @', () => expect(roles(user('@D-1 改一下', { targetRef: 'D-1', viaMention: true }))).toEqual({ 'D-1': 'mention' }))
  it('posted：在对象的详情里说的', () => expect(roles(user('改一下', { targetRef: 'P-2' }))).toEqual({ 'P-2': 'posted' }))
  it('主入口用 @ 选中对象发的：正文里没有 @，也算 mention', () => expect(roles(user('改一下', { targetRef: 'TK-2', viaMention: true }))).toEqual({ 'TK-2': 'mention' }))
  it('reply：答复跟着问题走', () => expect(roles(say('demo-architect', '好了', user('@S-1 改成 9 点', { targetRef: 'S-1' })))).toEqual({ 'S-1': 'reply' }))
  it('about：与对象有关的事件', () => expect(roles(add({ event: { actor: 'app', kind: 'task_updated', ref: 'TK-2', text: '更新任务' } }))).toEqual({ 'TK-2': 'about' }))
  it('正文里只是提到编号，不算', () => {
    const u = user('D-1 和 TK-2 谁先做？')
    expect(roles(u)).toEqual({})
    expect(roles(say('demo-architect', '先做 TK-2，再看 D-1', u))).toEqual({})
  })
})

describe('来源追溯', () => {
  it('设计 §5 的例子：讨论里提要求，建任务并在讨论里回复', () => {
    const request = add({ event: { actor: 'user', kind: 'discussion_replied', ref: 'D-124', text: '回复讨论 D-124' }, record: { object: 'D-124', no: 1, author: 'user', body: '先创建一个任务', log: { at: '2026-01-01 10:00' } } })
    const created = create('TK-558', request)
    const answer = add({ event: { actor: 'demo-architect', kind: 'discussion_replied', ref: 'D-124', text: '回复讨论 D-124' }, record: { object: 'D-124', no: 2, author: 'demo-architect', body: '已建任务 TK-558', log: { at: '2026-01-01 10:01' } }, replyTo: request })
    expect(roles(request)).toEqual({ 'D-124': 'posted', 'TK-558': 'origin' })
    expect(roles(created)).toEqual({ 'TK-558': 'about' })
    expect(roles(answer)).toEqual({ 'D-124': 'posted', 'TK-558': 'origin' })
    expect(db.relatedMessages('TK-558').map((m) => m.seq)).toEqual([request, answer])
  })

  it('先回复后建、先建后回复，一次请求建多个对象', () => {
    const u = user('做两件事')
    const first = say('demo-architect', '马上安排', u)
    create('TK-1', u)
    create('D-2', u)
    const last = say('demo-architect', '都建好了', u)
    for (const s of [u, first, last]) expect(roles(s)).toEqual({ 'TK-1': 'origin', 'D-2': 'origin' })
  })

  it('隔着别的 agent，一直找到用户请求', () => {
    const u = user('查一下')
    const relay = add({ event: { actor: 'demo-architect', kind: 'session_status', text: '请 worker 查' }, cause: u })
    create('TK-3', relay, 'demo-worker-1')
    expect(roles(u)).toEqual({ 'TK-3': 'origin' })
    expect(roles(relay)).toEqual({})
  })

  it('没有用户请求：以触发它的事件为来源', () => {
    const run = add({ event: { actor: 'scheduler:S-1', kind: 'scheduler_run', ref: 'S-1', text: '触发' } })
    create('TK-4', run)
    expect(roles(run)).toEqual({ 'S-1': 'about', 'TK-4': 'origin' })
  })

  it('没有触发者或编号不存在时留空', () => {
    create('TK-5')
    create('TK-6', 999)
    expect(db.relatedMessages('TK-5')).toEqual([])
    expect(db.relatedMessages('TK-6')).toEqual([])
  })

  it('建对象没写成：撤销时去掉用户请求上的来源标记', () => {
    const u = user('建一个')
    const r = db.commit([{ event: { actor: 'demo-architect', kind: 'task_created', ref: 'TK-7', text: '创建', inputSeq: u } }], { path: 'tasks/x.md', content: '' })
    expect(roles(u)).toEqual({ 'TK-7': 'origin' })
    db.undo(r.seqs, r.pending as number)
    expect(roles(u)).toEqual({})
  })
})

describe('送达与去重', () => {
  it('排队 → 送达；送达之后不会被改回去', () => {
    const u = user('你好')
    const at = (n: number): string => `2026-01-01T00:00:0${n}.000Z`
    db.recordDelivery({ seq: u, session: 'demo-architect', state: 'queued', at: at(1) })
    db.recordDelivery({ seq: u, session: 'demo-architect', state: 'delivered', at: at(2) })
    db.recordDelivery({ seq: u, session: 'demo-architect', state: 'failed', at: at(3) })
    db.recordDelivery({ seq: 999, session: 'demo-architect', state: 'delivered', at: at(3) })
    expect(db.deliveries()).toEqual([{ seq: u, session: 'demo-architect', state: 'delivered', queuedAt: at(1), deliveredAt: at(2) }])
  })

  it('source_key 相同的只记一次', () => {
    const it = { event: { actor: 'demo-architect', kind: 'session_status' as const, text: 'x' }, sourceKey: 'msg:1' }
    expect(db.commit([it, it]).seqs).toHaveLength(1)
    expect(db.commit([it]).seqs).toHaveLength(0)
  })
})
