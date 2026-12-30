import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ArchitectWaits, ESCALATE_MS, REMIND_MS } from '../../../src/main/project/architectWait'
import type { Task } from '../../../src/shared/types'

const MIN = 60_000

const task = (over: Partial<Task> = {}): Task => ({
  id: 'TK-1',
  title: '示例任务',
  body: '## 进展记录\n\n- 2026-01-01 10:00 · p-worker-1：做到一半，接口要定\n',
  status: 'blocked',
  priority: 'P1',
  createdBy: 'p-architect',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  blockedOn: { reason: '等决定接口' },
  ...over
})

describe('挂起等 architect 的跟踪（TK-563）', () => {
  let dir: string
  let sent: Array<{ key: string; text: string }>
  let cancelled: string[]
  const make = (): ArchitectWaits => new ArchitectWaits(dir, { send: (key, text) => void sent.push({ key, text }), cancel: (key) => void cancelled.push(key) })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fs-wait-'))
    sent = []
    cancelled = []
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** 挂起并送达 */
  const raised = async (w: ArchitectWaits, t: Task = task()): Promise<void> => {
    await w.raise(t, 'W-1')
    await w.delivered(sent[sent.length - 1].key)
  }

  it('挂起立即通知：任务号、原因、最新进展摘要', async () => {
    const w = make()
    await w.raise(task(), 'W-1')
    expect(sent).toHaveLength(1)
    for (const part of ['[flagship-event]', 'TK-1', 'W-1', '等决定接口', '接口要定']) expect(sent[0].text).toContain(part)
    expect(await w.pendingIds([task()])).toEqual(['TK-1'])
  })

  it('只等讨论 / 依赖 / 互斥资源（没有原因）：不通知', async () => {
    const w = make()
    for (const blockedOn of [undefined, { discussions: ['D-1'] }, { resources: ['MX-1'] }]) await w.raise(task({ blockedOn }), 'W-1')
    expect(sent).toEqual([])
    expect(await w.pendingIds([task()])).toEqual([])
  })

  it('两级提醒各只发一次：送达后 15 分钟提醒 architect，再过 30 分钟通知用户', async () => {
    const w = make()
    await raised(w)
    expect((await w.advance([task()], REMIND_MS - MIN)).escalate).toEqual([])
    expect(sent).toHaveLength(1)
    await w.advance([task()], MIN)
    expect(sent).toHaveLength(2)
    expect(sent[1].text).toContain('TK-1')
    expect((await w.advance([task()], ESCALATE_MS - MIN)).escalate).toEqual([])
    const out = await w.advance([task()], MIN)
    expect(out.escalate.map((e) => e.task)).toEqual(['TK-1'])
    expect((await w.advance([task()], 10 * ESCALATE_MS)).escalate).toEqual([])
    expect(sent).toHaveLength(2)
    expect(await w.pendingIds([task()])).toEqual(['TK-1'])
  })

  it('没送达不计时，每次检查补投同一个 key（注入队列据此去重）', async () => {
    const w = make()
    await w.raise(task(), 'W-1')
    await w.advance([task()], 10 * REMIND_MS)
    expect(new Set(sent.map((s) => s.key)).size).toBe(1)
    await w.delivered(sent[0].key)
    const before = sent.length
    await w.advance([task()], REMIND_MS - MIN)
    expect(sent).toHaveLength(before)
  })

  it('处理过：撤掉排队的通知，不再提醒也不再阻止休眠', async () => {
    const w = make()
    await raised(w)
    await w.handled('TK-1')
    expect(await w.pendingIds([task()])).toEqual([])
    await w.advance([task()], 10 * REMIND_MS)
    expect(sent).toHaveLength(1)
    expect(cancelled).toContain(sent[0].key)
  })

  it('任务已不再挂起 / 挂起原因已改：视为处理过', async () => {
    for (const next of [task({ status: 'todo', blockedOn: undefined }), task({ blockedOn: { reason: '等外部环境恢复' } })]) {
      const w = make()
      await raised(w)
      expect(await w.pendingIds([next])).toEqual([])
      await w.advance([next], 0)
      expect(await w.pendingIds([task()])).toEqual([])
    }
  })

  it('app 重启后继续跟踪：已送达的不重复通知，计时接着算', async () => {
    const first = make()
    await raised(first)
    await first.advance([task()], 10 * MIN)
    const second = make()
    await second.advance([task()], 0)
    expect(sent).toHaveLength(1)
    await second.advance([task()], 5 * MIN)
    expect(sent).toHaveLength(2)
  })

  it('app 请核对原因（D-150）：按满足 / 超时写明；已在提醒流程里的算 open', async () => {
    const w = make()
    await w.review(task(), 'satisfied')
    await w.review(task({ id: 'TK-2' }), 'stale')
    expect(sent[0].text).toContain('其他等待条件都满足了')
    expect(sent[1].text).toContain('超过 3 天没有变化')
    expect(await w.open('TK-1')).toBe(true)
    await w.handled('TK-1')
    expect(await w.open('TK-1')).toBe(false)
  })
})
