import { describe, expect, it } from 'vitest'
import { buildRouting } from '../../src/shared/routing'
import type { TimelineEntry } from '../../src/shared/timeline'
import type { EventKind } from '../../src/shared/types'
import { cornerObjects, GROUP_RECENT, layoutTimeline, shownText, standIn, type LayoutInput, type LayoutItem } from '../../src/renderer/timelineLayout'
import { EMPTY_FILTER } from '../../src/renderer/timelineView'

const at = (seq: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString()
const ev = (seq: number, kind: EventKind, extra: Partial<TimelineEntry> = {}): TimelineEntry => ({ seq, ts: at(seq), actor: 'demo-architect', kind, text: `t${seq}`, ...extra })
/** 在某个对象里说的一句 */
const said = (seq: number, object: string, extra: Partial<TimelineEntry> = {}): TimelineEntry => ev(seq, 'discussion_replied', { message: true, body: `b${seq}`, home: object, objects: [{ object, role: 'posted', no: seq }], ...extra })
const talk = (seq: number, extra: Partial<TimelineEntry> = {}): TimelineEntry => ev(seq, 'message_to_user', { message: true, ...extra })
const event = (seq: number): TimelineEntry => ev(seq, 'task_updated')

const lay = (entries: TimelineEntry[], o: Partial<LayoutInput> = {}): LayoutItem[] =>
  layoutTimeline({ entries, counts: {}, grouped: true, filter: EMPTY_FILTER, routing: buildRouting(entries), pinned: () => false, starts: new Map(), waiting: () => false, ...o }).items
/** 简写：单条 = 编号，折叠的事件 = f(…)，对象组 = D-1[…]，前面有没显示的写成 +n */
const show = (items: LayoutItem[]): string[] =>
  items.map((it) => (it.type === 'event' ? `${it.event.seq}` : it.type === 'group' ? `f(${it.events.map((e) => e.seq).join(',')})` : `${it.object}[${it.hidden > 0 ? `+${it.hidden} ` : ''}${it.events.map((e) => e.seq).join(',')}]`))

describe('分组', () => {
  it('同一个对象的消息合成一组，排在它最后一条消息的位置；其余按时间', () => {
    expect(show(lay([said(1, 'D-1'), talk(2), said(3, 'D-2'), said(4, 'D-1'), talk(5)]))).toEqual(['2', 'D-2[3]', 'D-1[1,4]', '5'])
  })

  it('普通事件折叠，不会挪动对象组', () => {
    expect(show(lay([said(1, 'D-1'), event(2), event(3), said(4, 'D-2'), event(5)]))).toEqual(['D-1[1]', 'f(2,3)', 'D-2[4]', 'f(5)'])
  })

  it('不属于任何对象的沿用对话分组', () => {
    const q = ev(1, 'user_input', { actor: 'user', message: true, deliveredTo: [{ session: 'demo-architect', at: at(1), note: '直接送达' }] })
    const entries = [q, talk(2), talk(3, { inputSeq: 1 })]
    const r = layoutTimeline({ entries, counts: {}, grouped: true, filter: EMPTY_FILTER, routing: buildRouting(entries), pinned: () => false, starts: new Map(), waiting: () => false })
    expect(show(r.items)).toEqual(['2', '1', '3'])
    expect([...r.grouped]).toEqual([3])
  })

  it('时间线模式、只看某个对象、详情面板：按时间排', () => {
    expect(show(lay([said(1, 'D-1'), talk(2), said(3, 'D-1')], { grouped: false }))).toEqual(['1', '2', '3'])
  })

  it('「更新了主题」：讨论详情里单独一行，主时间线里随事件折叠', () => {
    const entries = [event(1), ev(2, 'discussion_replied', { topicUpdate: true, objects: [{ object: 'D-1', role: 'about', no: 1 }] }), event(3)]
    expect(show(lay(entries, { grouped: false, scope: 'D-1' }))).toEqual(['f(1)', '2', 'f(3)'])
    expect(show(lay(entries))).toEqual(['f(1,2,3)'])
  })

  it('agent 之间的消息折叠在事件里', () => {
    expect(show(lay([talk(1), ev(2, 'agent_message', { to: 'demo-worker-1' }), event(3)]))).toEqual(['1', 'f(2,3)'])
  })
})

describe('去重', () => {
  it('属于多个对象的消息只出现一次，在它被说出来的那组', () => {
    const e = said(1, 'D-1', { objects: [{ object: 'D-1', role: 'posted', no: 1 }, { object: 'TK-2', role: 'origin' }] })
    expect(show(lay([e, said(2, 'TK-2')]))).toEqual(['D-1[1]', 'TK-2[2]'])
    expect(cornerObjects(e, undefined)).toEqual(['D-1', 'TK-2'])
  })

  it('提问卡片和题目记录：主时间线留卡片，详情里留题目；跳转时互为替身', () => {
    const card = ev(1, 'question_to_user', { ref: 'D-1', home: 'D-1', objects: [{ object: 'D-1', role: 'about' }] })
    const form = said(2, 'D-1', { inCard: true })
    expect(show(lay([card, form]))).toEqual(['D-1[1]'])
    expect(show(lay([card, form], { grouped: false, scope: 'D-1' }))).toEqual(['2'])
    expect(standIn([card, form], 2)).toBe(1)
    expect(standIn([card, form], 1, 'D-1')).toBe(2)
    expect(standIn([card, form], 1)).toBe(1)
  })
})

describe('组内折叠', () => {
  const many = Array.from({ length: 6 }, (_, i) => said(i + 1, 'D-1'))
  it('默认显示最近几条，其余写明还有几条；没读到的也算在内', () => {
    expect(GROUP_RECENT).toBe(3)
    expect(show(lay(many, { counts: { 'D-1': 40 } }))).toEqual(['D-1[+37 4,5,6]'])
  })
  it('展开过的从指定的那条开始', () => {
    expect(show(lay(many, { counts: { 'D-1': 6 }, starts: new Map([['D-1', { ts: at(2), seq: 2 }]]) }))).toEqual(['D-1[+1 2,3,4,5,6]'])
  })
  it('等用户回答的提问始终显示', () => {
    expect(show(lay(many, { waiting: (e) => e.seq === 1 }))).toEqual(['D-1[+2 1,4,5,6]'])
  })
})

describe('按需加载', () => {
  it('还没连续读到的部分不显示，组的位置在已读范围内才显示', () => {
    const entries = [said(1, 'D-1'), talk(2), talk(5), said(6, 'D-2')]
    expect(show(lay(entries, { cursor: { ts: at(5), seq: 5 } }))).toEqual(['5', 'D-2[6]'])
    expect(show(lay([...entries, said(7, 'D-1')], { cursor: { ts: at(5), seq: 5 } }))).toEqual(['5', 'D-2[6]', 'D-1[1,7]'])
  })
})

describe('正在看旧消息或答题时', () => {
  const frozenAt = { ts: at(4), seq: 4 }
  it('新消息加在组的末尾，组不挪位置，已显示的不收起', () => {
    const before = [said(1, 'D-1'), said(2, 'D-1'), said(3, 'D-1'), talk(4)]
    const after = [...before, said(5, 'D-1'), talk(6), said(7, 'D-3')]
    expect(show(lay(after, { frozenAt }))).toEqual(['D-1[1,2,3,5]', '4', '6', 'D-3[7]'])
    expect(show(lay(after))).toEqual(['4', 'D-1[+1 2,3,5]', '6', 'D-3[7]'])
  })
  it('对话分组同样不挪', () => {
    const q = ev(1, 'user_input', { actor: 'user', message: true, deliveredTo: [{ session: 'demo-architect', at: at(1), note: '直接送达' }] })
    const after = [q, talk(2, { inputSeq: 1 }), talk(4), talk(5, { inputSeq: 1 })]
    expect(show(lay(after, { frozenAt }))).toEqual(['1', '2', '5', '4'])
    expect(show(lay(after))).toEqual(['4', '1', '2', '5'])
  })
})

describe('标签和 @', () => {
  const mine = (text: string, extra: Partial<TimelineEntry> = {}): TimelineEntry => ev(1, 'user_input', { actor: 'user', message: true, text, ...extra })
  it('主动 @ 的显示在正文，不再重复成标签', () => {
    const e = mine('先这样', { targetRef: 'D-12', viaMention: true, objects: [{ object: 'D-12', role: 'mention' }, { object: 'TK-3', role: 'origin' }] })
    expect(shownText(e)).toBe('@D-12 先这样')
    expect(cornerObjects(e, undefined)).toEqual(['TK-3'])
    expect(shownText(mine('@D-12 先这样', { targetRef: 'D-12', viaMention: true, objects: [{ object: 'D-12', role: 'mention' }] }))).toBe('@D-12 先这样')
  })
  it('在详情里发的不写 @，所属对象用标签；编号前缀相同的不混淆', () => {
    const e = mine('看 @D-123', { targetRef: 'D-12', objects: [{ object: 'D-12', role: 'posted' }] })
    expect(shownText(e)).toBe('看 @D-123')
    expect(cornerObjects(e, undefined)).toEqual(['D-12'])
    expect(cornerObjects(e, 'D-12')).toEqual([])
    // 手打的 @编号 不是用 @ 选中的：照样带标签
    expect(cornerObjects(mine('看 @D-12', { targetRef: 'D-12', objects: [{ object: 'D-12', role: 'posted' }] }), undefined)).toEqual(['D-12'])
  })
  it('agent 自己写的 @编号 不隐藏标签（TK-580）', () => {
    const e = talk(1, { body: '看 @TK-3 和 @D-12', objects: [{ object: 'TK-3', role: 'about' }, { object: 'D-12', role: 'mention' }] })
    expect(cornerObjects(e, undefined)).toEqual(['TK-3', 'D-12'])
  })
  it('没有记下是用 @ 选中的（点「回复」发的、以前的消息）：不补 @，用标签', () => {
    const e = mine('同意', { targetRef: 'D-12', objects: [{ object: 'D-12', role: 'mention' }] })
    expect(shownText(e)).toBe('同意')
    expect(cornerObjects(e, undefined)).toEqual(['D-12'])
  })
})
