import { describe, expect, it } from 'vitest'
import type { Discussion, FlagshipEvent } from '../../src/shared/types'
import { groupTimeline } from '../../src/renderer/timelineGroups'
import { ARCHIVE_AFTER_MS, FAVORITE_AFTER_MS, isArchived, isFavorite, settledAtOf, settledTimes, splitDiscussions, nextQuestionId, isNextQuestionKey, prevQuestionId, isPrevQuestionKey, filterArchived, loadArchiveFilterFor, saveArchiveFilterFor } from '../../src/renderer/discussionArchive'

const T0 = Date.parse('2026-02-01T10:00:00Z')
const iso = (ms: number): string => new Date(ms).toISOString()
const disc = (id: string, status: Discussion['status'], updatedAt = iso(T0)): Discussion => ({ id, title: id, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: iso(T0 - 1e7), updatedAt, body: '' })
let seq = 0
const ev = (ref: string, status: string, at: number): FlagshipEvent => ({ seq: ++seq, ts: iso(at), actor: 'a', kind: 'discussion_status', ref, text: `讨论 ${ref} 状态变为 ${status}` })

describe('定论时间', () => {
  it('取最后一次变为 settled 的事件；之后变回非 settled 则作废；没有事件退回 updatedAt', () => {
    const times = settledTimes([ev('D-2', 'settled', T0), ev('D-3', 'settled', T0), ev('D-3', 'discussing', T0 + 1000), ev('D-4', 'discussing', T0), ev('D-4', 'settled', T0 + 5000)])
    expect(times.get('D-2')).toBe(T0)
    expect(times.has('D-3')).toBe(false)
    expect(times.get('D-4')).toBe(T0 + 5000)
    expect(settledAtOf(disc('D-9', 'settled', iso(T0 + 7)), times)).toBe(T0 + 7)
    expect(settledAtOf(disc('D-2', 'settled', iso(T0 + 999999)), times)).toBe(T0) // 事件更准确：之后的回复不改变定论时间
  })
  it('忽略其他事件类型与无法解析的时间', () => {
    const bad: FlagshipEvent = { seq: 1, ts: 'nope', actor: 'a', kind: 'discussion_status', ref: 'D-2', text: '讨论 D-2 状态变为 settled' }
    const other: FlagshipEvent = { seq: 2, ts: iso(T0), actor: 'a', kind: 'discussion_replied', ref: 'D-2', text: '回复讨论 D-2' }
    expect(settledTimes([bad, other]).size).toBe(0)
  })
})

describe('归档判定', () => {
  const times = settledTimes([ev('D-2', 'settled', T0)])
  const d = disc('D-2', 'settled')
  it('已关闭（closed）立即归档，被 Pin 的除外（TK-469）', () => {
    expect(isArchived(disc('D-5', 'closed'), new Map(), T0)).toBe(true)
    expect(isArchived({ ...disc('D-5', 'closed'), pinned: true }, new Map(), T0)).toBe(false)
  })
  it('D-1 与其他讨论一视同仁：已定论满 20 分钟归档，不足不归档，状态变回非定论后回到活跃区', () => {
    const d1Times = settledTimes([ev('D-1', 'settled', T0)])
    expect(isArchived(disc('D-1', 'settled'), d1Times, T0 + ARCHIVE_AFTER_MS - 1)).toBe(false)
    expect(isArchived(disc('D-1', 'settled'), d1Times, T0 + ARCHIVE_AFTER_MS)).toBe(true)
    expect(isArchived(disc('D-1', 'discussing'), d1Times, T0 + 1e9)).toBe(false)
  })
  it('不足 20 分钟不归档，满 20 分钟归档（TK-439，注入时间，不等真实时钟）', () => {
    expect(ARCHIVE_AFTER_MS).toBe(20 * 60_000)
    expect(isArchived(d, times, T0 + 19 * 60_000)).toBe(false)
    expect(isArchived(d, times, T0 + 20 * 60_000 - 1)).toBe(false)
    expect(isArchived(d, times, T0 + 20 * 60_000)).toBe(true)
  })
  it('非 settled 不归档（状态回退回活跃区）；时间无法解析不归档', () => {
    expect(isArchived(disc('D-2', 'discussing'), times, T0 + 1e9)).toBe(false)
    expect(isArchived(disc('D-5', 'settled', 'bad'), new Map(), T0 + 1e9)).toBe(false)
  })
})

describe('splitDiscussions', () => {
  const now = T0 + 25 * 60_000 // D-1 / D-2 / D-3 定论已满 20 分钟，D-4 只定论 1 分钟
  const events = [ev('D-2', 'settled', T0), ev('D-3', 'settled', T0 + 60_000), ev('D-4', 'settled', now - 60_000), ev('D-1', 'settled', T0)]
  const ds = [disc('D-1', 'settled'), disc('D-2', 'settled'), disc('D-3', 'settled'), disc('D-4', 'settled'), disc('D-5', 'needs-user'), disc('D-6', 'discussing')]
  it('活跃：待回答 / 讨论中 / 定论不足 20 分钟；已归档（含 D-1）按定论时间倒序', () => {
    const r = splitDiscussions(ds, events, now)
    expect(r.active.map((d) => d.id)).toEqual(['D-5', 'D-6', 'D-4'])
    expect(r.archived.map((d) => d.id)).toEqual(['D-3', 'D-2', 'D-1'])
  })
  it('不修改入参；再次回复使状态变回 discussing 后回到活跃区', () => {
    const copy = [...ds]
    splitDiscussions(ds, events, now)
    expect(ds).toEqual(copy)
    const back = ds.map((d) => (d.id === 'D-2' ? { ...d, status: 'discussing' as const } : d))
    const r = splitDiscussions(back, [...events, ev('D-2', 'discussing', now - 1000)], now)
    expect(r.archived.map((d) => d.id)).toEqual(['D-3', 'D-1'])
    expect(r.active.map((d) => d.id)).toContain('D-2')
  })
  it('随时间推移自动归档（同一份数据，now 推进）', () => {
    expect(splitDiscussions(ds, events, now).archived.map((d) => d.id)).not.toContain('D-4')
    expect(splitDiscussions(ds, events, now + ARCHIVE_AFTER_MS).archived.map((d) => d.id)).toContain('D-4')
  })
})

describe('收藏（TK-474）：Pin 的讨论久未更新折入收藏', () => {
  const pin = (d: Discussion): Discussion => ({ ...d, pinned: true })
  const H = 3600_000
  const events = [ev('D-1', 'settled', T0)]

  it('被 Pin 的讨论最后活动满 24 小时才进入收藏（差 1 毫秒不进）', () => {
    const d = pin(disc('D-1', 'discussing', iso(T0)))
    expect(isFavorite(d, T0 + FAVORITE_AFTER_MS - 1)).toBe(false)
    expect(isFavorite(d, T0 + FAVORITE_AFTER_MS)).toBe(true)
    expect(splitDiscussions([d], events, T0 + FAVORITE_AFTER_MS).favorites.map((x) => x.id)).toEqual(['D-1'])
  })

  it('有新活动（updatedAt 刷新）后回到置顶区，并从这次活动重新计时', () => {
    const now = T0 + 25 * H
    const fresh = pin(disc('D-1', 'discussing', iso(T0 + 23 * H))) // 距今 2 小时
    const r = splitDiscussions([fresh], events, now)
    expect(r.favorites).toEqual([])
    expect(r.active.map((d) => d.id)).toEqual(['D-1'])
    expect(isFavorite(fresh, T0 + 23 * H + FAVORITE_AFTER_MS)).toBe(true)
  })

  it('等待回答（needs-user）的 Pin 讨论永远不进收藏，始终留在置顶区（即使久未更新）', () => {
    const now = T0 + 480 * H
    const asking = pin(disc('D-1', 'needs-user', iso(T0)))
    expect(isFavorite(asking, now)).toBe(false)
    const r = splitDiscussions([asking], events, now)
    expect(r.favorites).toEqual([])
    expect(r.active.map((d) => d.id)).toEqual(['D-1'])
  })

  it('收藏的讨论不进活跃区也不进已归档；多个收藏按最后活动倒序', () => {
    const now = T0 + 72 * H
    const ds = [pin(disc('D-1', 'settled', iso(T0))), pin(disc('D-2', 'discussing', iso(T0 + H))), disc('D-3', 'discussing', iso(T0))]
    const r = splitDiscussions(ds, events, now)
    expect(r.favorites.map((d) => d.id)).toEqual(['D-2', 'D-1'])
    expect(r.active.map((d) => d.id)).toEqual(['D-3'])
    expect(r.archived).toEqual([])
  })

  it('取消 Pin 后按普通规则：定论满 20 分钟即归档，不进收藏', () => {
    const now = T0 + 48 * H
    const unpinned = disc('D-1', 'settled', iso(T0))
    expect(isFavorite(unpinned, now)).toBe(false)
    const r = splitDiscussions([unpinned], events, now)
    expect(r.favorites).toEqual([])
    expect(r.archived.map((d) => d.id)).toEqual(['D-1'])
  })

  it('不 Pin 的讨论不受影响：久未更新也留在活跃区', () => {
    const d = disc('D-1', 'discussing', iso(T0))
    expect(isFavorite(d, T0 + 48 * H)).toBe(false)
    expect(splitDiscussions([d], events, T0 + 48 * H).active.map((x) => x.id)).toEqual(['D-1'])
  })
})

describe('Pin（TK-91）', () => {
  const pin = (d: Discussion): Discussion => ({ ...d, pinned: true })
  const events2 = [ev('D-1', 'settled', T0), ev('D-2', 'settled', T0), ev('D-3', 'settled', T0 + 60_000)]
  const now = T0 + 60 * 60_000

  it('Pin 优先于"定论满 5 分钟"：被 Pin 的永远不归档；取消 Pin 后立即归档', () => {
    const times = settledTimes(events2)
    expect(isArchived(pin(disc('D-1', 'settled')), times, now)).toBe(false)
    expect(isArchived(disc('D-1', 'settled'), times, now)).toBe(true)
  })

  it('被 Pin 的置顶在活跃区最上方，Pin 之间按更新时间倒序；其后才是等待回答 > 讨论中 > 定论不足 5 分钟', () => {
    const ds = [
      disc('D-5', 'needs-user'),
      pin(disc('D-1', 'settled', iso(T0 + 1000))),
      disc('D-6', 'discussing'),
      pin(disc('D-2', 'settled', iso(T0 + 5000))),
      pin(disc('D-7', 'needs-user', iso(T0 + 3000))),
      disc('D-3', 'settled')
    ]
    const r = splitDiscussions(ds, events2, now)
    expect(r.active.map((d) => d.id)).toEqual(['D-2', 'D-7', 'D-1', 'D-5', 'D-6'])
    expect(r.archived.map((d) => d.id)).toEqual(['D-3'])
  })

  it('Pin 的讨论从归档组回到活跃区；取消 Pin 后按普通规则归档', () => {
    const settled = [disc('D-1', 'settled'), disc('D-2', 'settled')]
    expect(splitDiscussions(settled, events2, now).archived.map((d) => d.id)).toEqual(['D-2', 'D-1'])
    const withPin = [pin(settled[0]), settled[1]]
    const r = splitDiscussions(withPin, events2, now)
    expect(r.active.map((d) => d.id)).toEqual(['D-1'])
    expect(r.archived.map((d) => d.id)).toEqual(['D-2'])
  })

  it('时间线摘要把 Pin 事件并入讨论段', () => {
    const e = (seq: number, kind: FlagshipEvent['kind'], text: string): FlagshipEvent => ({ seq, ts: iso(T0 + seq), actor: 'user', kind, ref: 'D-1', text })
    const groups = groupTimeline([e(1, 'discussion_pin', '讨论 D-1 已 Pin'), e(2, 'discussion_pin', '讨论 D-1 已取消 Pin')])
    const summary = groups.flatMap((g) => (g.type === 'group' ? g.summary.segments : [])).join(' ')
    expect(summary).toContain('D-1')
    expect(summary).toContain('取消 Pin')
  })
})

describe('下一个问题（TK-112）', () => {
  const list = [disc('D-1', 'needs-user'), disc('D-2', 'discussing'), disc('D-3', 'needs-user'), disc('D-4', 'needs-user')]
  it('按列表顺序取当前之后第一个 needs-user，跳过非 needs-user', () => {
    expect(nextQuestionId(list, 'D-1')).toBe('D-3')
    expect(nextQuestionId(list, 'D-3')).toBe('D-4')
  })
  it('到末尾回到第一个', () => {
    expect(nextQuestionId(list, 'D-4')).toBe('D-1')
  })
  it('当前不是 needs-user：取列表中第一个 needs-user（含当前在它们之间 / 之后）', () => {
    expect(nextQuestionId(list, 'D-2')).toBe('D-3')
    expect(nextQuestionId([...list, disc('D-5', 'settled')], 'D-5')).toBe('D-1')
  })
  it('除当前外没有 needs-user：undefined', () => {
    expect(nextQuestionId([disc('D-1', 'needs-user'), disc('D-2', 'settled')], 'D-1')).toBeUndefined()
    expect(nextQuestionId([disc('D-1', 'discussing')], 'D-1')).toBeUndefined()
    expect(nextQuestionId([], 'D-1')).toBeUndefined()
  })
})

describe('快捷键 Cmd+Shift+↓', () => {
  const k = (o: Partial<Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>>): Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'> => ({ key: 'ArrowDown', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, ...o })
  it('触发与不触发', () => {
    expect(isNextQuestionKey(k({}))).toBe(true)
    expect(isNextQuestionKey(k({ metaKey: false, ctrlKey: true }))).toBe(true)
    expect(isNextQuestionKey(k({ shiftKey: false }))).toBe(false)
    expect(isNextQuestionKey(k({ metaKey: false }))).toBe(false)
    expect(isNextQuestionKey(k({ key: 'ArrowUp' }))).toBe(false)
    expect(isNextQuestionKey(k({ altKey: true }))).toBe(false)
  })
})

describe('上一个问题（TK-287，与下一个对称）', () => {
  const list = [disc('D-1', 'needs-user'), disc('D-2', 'discussing'), disc('D-3', 'needs-user'), disc('D-4', 'needs-user')]
  it('取当前之前第一个 needs-user，跳过非 needs-user', () => {
    expect(prevQuestionId(list, 'D-4')).toBe('D-3')
    expect(prevQuestionId(list, 'D-3')).toBe('D-1')
  })
  it('在开头时回到最后一个 needs-user', () => {
    expect(prevQuestionId(list, 'D-1')).toBe('D-4')
  })
  it('当前不是 needs-user：取最后一个 needs-user', () => {
    expect(prevQuestionId(list, 'D-2')).toBe('D-4')
    expect(prevQuestionId([...list, disc('D-5', 'settled')], 'D-5')).toBe('D-4')
  })
  it('与下一个互逆：上一个再下一个回到原讨论', () => {
    const p = prevQuestionId(list, 'D-3')
    expect(p).toBeDefined()
    expect(nextQuestionId(list, p ?? '')).toBe('D-3')
  })
  it('除当前外没有 needs-user：undefined', () => {
    expect(prevQuestionId([disc('D-1', 'needs-user'), disc('D-2', 'settled')], 'D-1')).toBeUndefined()
    expect(prevQuestionId([disc('D-1', 'discussing')], 'D-1')).toBeUndefined()
    expect(prevQuestionId([], 'D-1')).toBeUndefined()
  })
})

describe('快捷键 Cmd+Shift+↑', () => {
  const k = (o: Partial<Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>>): Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'> => ({ key: 'ArrowUp', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, ...o })
  it('触发与不触发', () => {
    expect(isPrevQuestionKey(k({}))).toBe(true)
    expect(isPrevQuestionKey(k({ metaKey: false, ctrlKey: true }))).toBe(true)
    expect(isPrevQuestionKey(k({ shiftKey: false }))).toBe(false)
    expect(isPrevQuestionKey(k({ key: 'ArrowDown' }))).toBe(false)
    expect(isPrevQuestionKey(k({ altKey: true }))).toBe(false)
  })
})


describe('讨论分级的归档与筛选（D-98）', () => {
  const quick = { ...disc('D-q', 'settled'), quick: true }
  const doc = { ...disc('D-d', 'settled'), repoPath: 'docs/a.md' }
  const plain = disc('D-p', 'settled')
  const times = settledTimes([ev('D-q', 'settled', T0), ev('D-d', 'settled', T0), ev('D-p', 'settled', T0)])
  it('确认类定论即归档；讨论 / 文档仍满 20 分钟才归档；未定论的确认不归档', () => {
    expect(isArchived(quick, times, T0)).toBe(true)
    expect(isArchived(plain, times, T0 + 1000)).toBe(false)
    expect(isArchived(doc, times, T0 + ARCHIVE_AFTER_MS - 1)).toBe(false)
    expect(isArchived(plain, times, T0 + ARCHIVE_AFTER_MS)).toBe(true)
    expect(isArchived({ ...quick, status: 'needs-user' }, times, T0 + 1e9)).toBe(false)
    expect(isArchived({ ...quick, pinned: true }, times, T0 + 1e9)).toBe(false)
  })
  it('筛选：默认只显示文档 + 讨论，确认收起；可选全部 / 单类', () => {
    const all = [quick, doc, plain]
    expect(filterArchived(all, undefined).map((d) => d.id)).toEqual(['D-d', 'D-p'])
    expect(filterArchived(all, 'all')).toHaveLength(3)
    expect(filterArchived(all, 'quick').map((d) => d.id)).toEqual(['D-q'])
  })
  it('筛选按项目记住；无效值与存储异常回到默认', () => {
    const m = new Map<string, string>()
    const st = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
    expect(loadArchiveFilterFor(st, 'a')).toBeUndefined()
    saveArchiveFilterFor(st, 'a', 'quick')
    expect(loadArchiveFilterFor(st, 'a')).toBe('quick')
    expect(loadArchiveFilterFor(st, 'b')).toBeUndefined()
    m.set('flagship.rightPanel.archiveKind:b', 'bogus')
    expect(loadArchiveFilterFor(st, 'b')).toBeUndefined()
    expect(loadArchiveFilterFor({ getItem: () => { throw new Error('x') } }, 'a')).toBeUndefined()
  })
})
