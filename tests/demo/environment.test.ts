import { describe, expect, it, vi } from 'vitest'
import script from '../../demo/examples/demo'
import { createDemoDate, formatDemoClock, formatDemoMinute } from '../../demo/src/clock'
import { createFakeApi } from '../../demo/src/fakeApi'
import { frameAt } from '../../demo/src/state'
import type { DemoBeat } from '../../demo/src/types'

describe('剧本时钟', () => {
  const NOW = Date.parse('2026-01-05T23:30:00+08:00')
  const D = createDemoDate(() => NOW)
  it('现在 = 剧本时间', () => {
    expect(D.now()).toBe(NOW)
    expect(new D().getTime()).toBe(NOW)
    expect(new D() instanceof Date).toBe(true)
  })
  it('本地字段一律是北京时间，与观众电脑的时区无关', () => {
    const d = new D('2026-01-05T16:30:05Z')
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getDay()]).toEqual([2026, 0, 6, 0, 30, 5, 2])
    expect(d.getTimezoneOffset()).toBe(-480)
    expect(d.toLocaleString('zh-CN', { hour12: false })).toContain('2026/1/6')
  })
  it('没写时区的时间按北京时间解析，写了的按原样，纯日期按 UTC', () => {
    const at = Date.parse('2026-01-05T08:00:00Z')
    expect(new D(2026, 0, 5, 16, 0).getTime()).toBe(at)
    expect(new D('2026-01-05T16:00:00').getTime()).toBe(at)
    expect(D.parse('2026-01-05 16:00')).toBe(at)
    expect(D.parse('2026-01-05T03:00:00-05:00')).toBe(at)
    expect(D.parse('2026-01-05')).toBe(Date.parse('2026-01-05T00:00:00Z'))
    expect(Number.isNaN(new D('不是时间').getTime())).toBe(true)
  })
  it('setHours 等也按北京时间改', () => {
    const d = new D('2026-01-05T16:30:00Z')
    d.setHours(0, 0, 0, 0)
    expect(d.toISOString()).toBe('2026-01-05T16:00:00.000Z')
  })
  it('控制条的剧情时间', () => expect(formatDemoClock('2026-01-05T16:05:09Z')).toBe('01-06 周二 00:05'))
  it('讨论记录的时间格式', () => expect(formatDemoMinute('2026-01-05T16:05:09Z')).toBe('2026-01-06 00:05'))
})

describe('假接口', () => {
  const load = (step: number): { fake: ReturnType<typeof createFakeApi>; log: ReturnType<typeof vi.fn<(m: string) => void>> } => {
    const log = vi.fn<(m: string) => void>()
    const fake = createFakeApi(log)
    fake.load(frameAt(script, step))
    return { fake, log }
  }
  it('返回当前这一步的数据', async () => {
    const { fake, log } = load(5)
    expect((await fake.api.listTasks()).map((t) => t.id)).toEqual(['TK-1'])
    expect((await fake.api.getCurrentProject())?.slug).toBe('demo')
    fake.load(frameAt(script, 1))
    expect(await fake.api.getCurrentProject()).toBeNull()
    expect(log).not.toHaveBeenCalled()
  })
  it('写操作不报错、不改变数据，并在控制台记一条', async () => {
    const { fake, log } = load(5)
    const before = structuredClone(await fake.api.listTasks())
    await expect(fake.api.addTaskComment('TK-1', '留言')).resolves.toBeUndefined()
    await expect(fake.api.replyDiscussion('D-2', '回复')).resolves.toBeUndefined()
    await expect(fake.api.setTaskPhase('TK-1', null)).resolves.toBeUndefined()
    expect(await fake.api.listTasks()).toEqual(before)
    expect(log.mock.calls.map((c) => c[0])).toEqual(['addTaskComment', 'replyDiscussion', 'setTaskPhase'].map((n) => expect.stringContaining(n)))
  })
  it('memory、独占申请与附图取自剧本；没写的 memory 为空，没有的附图报错', async () => {
    const card = { requests: [], impact: [] }
    const fake = createFakeApi(() => undefined)
    const beats = [{ at: '2026-01-05T10:00:00+08:00', changes: [{ op: 'memory', role: 'architect', set: { content: '文案用中文', updatedBy: 'architect' } }, { op: 'resource', set: { pending: [card] } }] }] satisfies DemoBeat[]
    fake.load(frameAt({ title: 't', startAt: '2026-01-05T09:00:00+08:00', attachments: { 'a.svg': 'data:x' }, acts: [{ title: 'a', steps: [{ title: 's', narration: '', beats }] }] }, 1))
    expect(await fake.api.getMemory('architect')).toEqual({ content: '文案用中文', updatedBy: 'architect', updatedAt: '2026-01-05T10:00:00+08:00', version: '1' })
    expect((await fake.api.getMemory('reviewer')).content).toBe('')
    expect(await fake.api.resourcePendingList()).toEqual([card])
    expect(await fake.api.readAttachment('attachments/a.svg')).toBe('data:x')
    await expect(fake.api.readAttachment('attachments/b.svg')).rejects.toThrow('b.svg')
  })
  it('订阅返回取消函数', () => {
    const off: unknown = load(1).fake.api.onEvent(() => undefined)
    expect(off).toBeTypeOf('function')
  })
})
