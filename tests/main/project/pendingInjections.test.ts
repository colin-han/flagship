import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PENDING_MAX_AGE_MS, PendingInjectionStore, type PendingInjection } from '../../../src/main/project/pendingInjections'
import { SessionInjector } from '../../../src/main/project/taskReview'
import { wrapInput } from '../../../src/main/project/triageBridge'
import { setDataFileNotifier } from '../../../src/main/store/dataFile'
import type { SessionStatus } from '../../../src/shared/types'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-pending-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const entry = (key: string, extra: Partial<PendingInjection> = {}): PendingInjection => ({ session: 'p-worker-1', key, text: `t-${key}`, createdAt: 1000, ...extra })
const fileOf = async (): Promise<PendingInjection[]> => JSON.parse(await readFile(join(dir, 'pending-injections.json'), 'utf8')) as PendingInjection[]

describe('PendingInjectionStore', () => {
  it('add / remove / load：同收件人 + key 去重；落盘内容与内存一致', async () => {
    const s = new PendingInjectionStore(dir)
    await s.add(entry('a'))
    await s.add(entry('a'))
    await s.add(entry('b'))
    await s.add(entry('a', { session: 'p-reviewer' })) // 同 key 不同收件人是另一条
    expect((await s.load()).map((e) => `${e.session}:${e.key}`)).toEqual(['p-worker-1:a', 'p-worker-1:b', 'p-reviewer:a'])
    await s.remove('p-worker-1', 'a')
    expect((await fileOf()).map((e) => `${e.session}:${e.key}`)).toEqual(['p-worker-1:b', 'p-reviewer:a'])
  })

  it('文件不存在或损坏按空处理（损坏会上报）', async () => {
    const errors: string[] = []
    const restore = setDataFileNotifier((m) => void errors.push(m))
    const s = new PendingInjectionStore(dir)
    expect(await s.load()).toEqual([])
    await writeFile(join(dir, 'pending-injections.json'), '{not json')
    expect(await s.load()).toEqual([])
    expect(errors.some((m) => m.includes('pending-injections.json') && m.includes('损坏'))).toBe(true)
    restore()
    await writeFile(join(dir, 'pending-injections.json'), JSON.stringify([entry('ok'), { bad: true }]))
    expect((await s.load()).map((e) => e.key)).toEqual(['ok'])
  })

  it('并发写入串行化：不丢条目', async () => {
    const s = new PendingInjectionStore(dir)
    await Promise.all(Array.from({ length: 20 }, (_, i) => s.add(entry(`k${i}`))))
    expect(await s.load()).toHaveLength(20)
  })

  it('prune：按条件丢弃并返回被丢弃的条目', async () => {
    const s = new PendingInjectionStore(dir)
    await s.add(entry('old', { createdAt: 0 }))
    await s.add(entry('new', { createdAt: PENDING_MAX_AGE_MS }))
    await s.add(entry('gone', { session: 'p-deleted', createdAt: PENDING_MAX_AGE_MS }))
    const now = PENDING_MAX_AGE_MS + 1000
    const dropped = await s.prune((e) => now - e.createdAt > PENDING_MAX_AGE_MS || e.session === 'p-deleted')
    expect(dropped.map((e) => e.key).sort()).toEqual(['gone', 'old'])
    expect((await s.load()).map((e) => e.key)).toEqual(['new'])
  })
})

describe('SessionInjector 持久化 wake:false 条目（TK-140）', () => {
  function setup(initial: SessionStatus) {
    let status = initial
    const writes: string[] = []
    const wakes: number[] = []
    const added: string[] = []
    const removed: string[] = []
    const inj = new SessionInjector({
      write: (_n, text) => void writes.push(text),
      sessionName: 'p-worker-1',
      getStatus: () => status,
      wake: () => void wakes.push(1),
      persist: { add: (e) => void added.push(e.key), remove: (k) => void removed.push(k) },
      now: () => 5000
    })
    return { inj, writes, wakes, added, removed, setStatus: (s: SessionStatus) => void (status = s) }
  }

  it('不唤醒的类别入队时落盘；休眠收件人不被唤醒，醒来（idle）后投递一次并删除落盘条目', () => {
    const h = setup('dormant')
    h.inj.enqueueOnce('moved:1', 'void', 'passive')
    expect(h.added).toEqual(['moved:1'])
    expect(h.wakes).toEqual([])
    h.setStatus('idle')
    h.inj.flush()
    expect(h.writes).toEqual([wrapInput('void')])
    expect(h.removed).toEqual(['moved:1'])
    h.inj.flush()
    expect(h.writes).toHaveLength(1)
  })

  it('普通（会唤醒的）注入不落盘', () => {
    const h = setup('idle')
    h.inj.enqueueOnce('k', 'x', 'reminder')
    expect(h.added).toEqual([])
    expect(h.removed).toEqual([])
  })

  it('restore：放回队列但不唤醒、不重复落盘；同 key 已在队列中则忽略；醒来后只投递一次', () => {
    const h = setup('dormant')
    h.inj.restore({ key: 'moved:1', text: 'void', createdAt: 1 })
    h.inj.restore({ key: 'moved:1', text: 'void', createdAt: 1 })
    h.inj.enqueueOnce('moved:1', 'void', 'passive') // 重启后又收到同一条：去重
    expect(h.inj.pending).toBe(1)
    expect(h.added).toEqual([])
    expect(h.wakes).toEqual([])
    h.setStatus('idle')
    h.inj.flush()
    expect(h.writes).toEqual([wrapInput('void')])
    expect(h.removed).toEqual(['moved:1'])
  })
})

describe('SessionInjector 的消息类别（TK-735）', () => {
  function setupKinds(initial: SessionStatus) {
    let status = initial
    const writes: string[] = []
    const wakes: number[] = []
    const added: { key: string; kind?: string }[] = []
    const removed: string[] = []
    const inj = new SessionInjector({
      write: (_n, text) => void writes.push(text),
      sessionName: 'p-worker-1',
      getStatus: () => status,
      wake: () => void wakes.push(1),
      persist: { add: (e) => void added.push({ key: e.key, ...(e.kind !== undefined ? { kind: e.kind } : {}) }), remove: (k) => void removed.push(k) },
      now: () => 5000
    })
    return { inj, writes, wakes, added, removed, setStatus: (s: SessionStatus) => void (status = s) }
  }

  it('落盘时记下类别；提醒（reminder）不落盘，重启后不补送', () => {
    const h = setupKinds('idle')
    h.inj.enqueueOnce('mutex-granted:TK-1:r', 'granted', 'notice')
    h.inj.enqueueOnce('resource-expiry:r', 'expiring', 'reminder')
    expect(h.added).toEqual([{ key: 'mutex-granted:TK-1:r', kind: 'notice' }])
  })

  it('restore 带 notice 类别：休眠的收件人被唤醒，醒来后投递一次', () => {
    const h = setupKinds('dormant')
    h.inj.restore({ key: 'mutex-granted:TK-1:r', text: 'granted', createdAt: 1, kind: 'notice' })
    expect(h.wakes).toHaveLength(1)
    expect(h.writes).toEqual([])
    h.setStatus('idle')
    h.inj.flush()
    expect(h.writes).toEqual([wrapInput('granted')])
    expect(h.removed).toEqual(['mutex-granted:TK-1:r']) // 送达后从落盘记录删除，不会重复补送
  })

  it('restore 带 passive 类别：不唤醒休眠的收件人', () => {
    const h = setupKinds('dormant')
    h.inj.restore({ key: 'discussion-closed:D-3', text: 'closed', createdAt: 1, kind: 'passive' })
    expect(h.wakes).toEqual([])
  })

  it('旧条目没有类别：按原来的方式恢复，不唤醒', () => {
    const h = setupKinds('dormant')
    h.inj.restore({ key: 'mutex-granted:TK-1:r', text: 'granted', createdAt: 1 })
    expect(h.wakes).toEqual([])
  })
})
