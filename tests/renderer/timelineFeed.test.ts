import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TimelineEntry, TimelinePage } from '../../src/shared/timeline'
import { FEED_PAGE, TimelineFeed, type FeedApi } from '../../src/renderer/timelineFeed'

const entry = (seq: number, text = `t${seq}`): TimelineEntry => ({ seq, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), actor: 'demo-architect', kind: 'message_to_user', text, message: true })

/** 主进程那一侧：all 里的都是连续的消息。 */
function server(n: number): { all: TimelineEntry[]; api: FeedApi; calls: string[] } {
  const all = Array.from({ length: n }, (_, i) => entry(i + 1))
  const calls: string[] = []
  const api: FeedApi = {
    timelinePage: async (req): Promise<TimelinePage> => {
      calls.push(req.until ? 'until' : req.before ? 'older' : 'first')
      const older = all.filter((e) => !req.before || e.seq < req.before.seq)
      const entries = req.until ? older.filter((e) => e.seq >= (req.until?.seq ?? 0)) : older.slice(-req.limit)
      const first = entries[0]
      return { entries, ...(first ? { cursor: { ts: first.ts, seq: first.seq } } : {}), more: (first?.seq ?? 0) > 1, counts: { 'D-1': all.length }, upTo: all.length }
    },
    timelineGroup: async () => ({ entries: [all[0] as TimelineEntry], more: false, counts: { 'D-1': all.length }, upTo: all.length }),
    timelineUpdate: async (_q, after, changed) => {
      calls.push(`update>${after}${changed.length > 0 ? `+${changed.join(',')}` : ''}`)
      return { entries: all.filter((e) => e.seq > after || changed.includes(e.seq)), counts: {}, upTo: all.length }
    }
  }
  return { all, api, calls }
}
const seqs = (f: TimelineFeed): number[] => f.snapshot().entries.map((e) => e.seq)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())
const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(100)

describe('按需加载', () => {
  it('有人看才读，先读最新一段，往上再读更早的', async () => {
    const s = server(400)
    const f = new TimelineFeed(s.api, {})
    await flush()
    expect(s.calls).toEqual([])
    f.subscribe(() => undefined)
    await flush()
    expect(f.snapshot()).toMatchObject({ ready: true, more: true })
    expect(seqs(f)).toHaveLength(FEED_PAGE)
    await Promise.all([f.older(), f.older()])
    expect(seqs(f)[0]).toBe(400 - 2 * FEED_PAGE + 1)
    await f.older()
    await f.older()
    expect(seqs(f)).toHaveLength(400)
    expect(s.calls).toEqual(['first', 'older', 'older'])
  })

  it('连着来的事件合起来读一次，只取新增的和变了的', async () => {
    const s = server(3)
    const f = new TimelineFeed(s.api, {})
    f.subscribe(() => undefined)
    await flush()
    s.all.push(entry(4), entry(5))
    s.all[1] = entry(2, '改过')
    f.poke([4])
    f.poke([5, 2])
    await flush()
    expect(s.calls).toEqual(['first', 'update>3+2'])
    expect(seqs(f)).toEqual([1, 2, 3, 4, 5])
    expect(f.snapshot().entries[1]?.text).toBe('改过')
  })

  it('没人看时不读，再次打开时补上', async () => {
    const s = server(1)
    const f = new TimelineFeed(s.api, {})
    f.subscribe(() => undefined)()
    await flush()
    s.all.push(entry(2))
    f.poke([2])
    await flush()
    const before = s.calls.length
    f.subscribe(() => undefined)
    await flush()
    expect(s.calls.length).toBe(before + 1)
    expect(seqs(f)).toEqual([1, 2])
  })

  it('定位到没读到的消息：一直读到它；已经在的不再读', async () => {
    const s = server(400)
    const f = new TimelineFeed(s.api, {})
    f.subscribe(() => undefined)
    await flush()
    expect(await f.reach(10, true)).toBe(true)
    expect(seqs(f)[0]).toBe(10)
    expect(await f.reach(300, true)).toBe(true)
    expect(s.calls).toEqual(['first', 'until'])
    expect(await f.reach(9999, true)).toBe(false)
  })

  it('读组里更早的消息不改变连续部分的起点；读取失败给出原因，重试后恢复', async () => {
    const s = server(400)
    const f = new TimelineFeed(s.api, {})
    f.subscribe(() => undefined)
    await flush()
    const { cursor } = f.snapshot()
    await f.group('D-1', cursor!)
    expect(f.snapshot().cursor).toEqual(cursor)
    expect(seqs(f)[0]).toBe(1)
    const update = s.api.timelineUpdate
    s.api.timelineUpdate = () => Promise.reject(new Error('磁盘错误'))
    f.poke()
    await flush()
    expect(f.snapshot().error).toBe('磁盘错误')
    s.api.timelineUpdate = update
    s.all.push(entry(401))
    f.poke()
    await flush()
    expect(f.snapshot().error).toBeUndefined()
    expect(seqs(f).at(-1)).toBe(401)
  })
})
