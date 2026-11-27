import { appendFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventLog } from '../../../src/main/store/eventLog'
import type { FlagshipEvent } from '../../../src/shared/types'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eventlog-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('EventLog', () => {
  it('seq increases across instances', async () => {
    const a = new EventLog(dir)
    const e1 = await a.append({ actor: 'u', kind: 'user_input', text: 'x' })
    const e2 = await new EventLog(dir).append({ actor: 'u', kind: 'user_input', text: 'y' })
    expect([e1.seq, e2.seq]).toEqual([1, 2])
    expect((await a.list(1)).map((e) => e.seq)).toEqual([2])
  })

  it('concurrent appends get unique seqs and emit events', async () => {
    const log = new EventLog(dir)
    const seen: FlagshipEvent[] = []
    log.on('event', (e) => seen.push(e))
    await Promise.all(
      Array.from({ length: 8 }, () => log.append({ actor: 'u', kind: 'error', text: 't' }))
    )
    expect((await log.list()).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(seen).toHaveLength(8)
  })

  it('list on missing file returns empty', async () => {
    expect(await new EventLog(dir).list()).toEqual([])
  })

  it('cross-instance concurrent appends give contiguous unique seqs', async () => {
    const a = new EventLog(dir)
    const b = new EventLog(dir)
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (i % 2 ? a : b).append({ actor: 'u', kind: 'error', text: 't' })
      )
    )
    expect((await a.list()).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })

  it('corrupt line throws error with line number', async () => {
    const log = new EventLog(dir)
    await log.append({ actor: 'u', kind: 'error', text: 't' })
    await writeFile(join(dir, 'events.jsonl'), '{"seq":1,"ts":"x","actor":"u","kind":"error","text":"t"}\nnot json\n')
    await expect(log.list()).rejects.toThrow(/第 2 行/)
  })

  it('throwing listener does not reject append and is reported on listenerError', async () => {
    const log = new EventLog(dir)
    const errors: unknown[] = []
    log.on('listenerError', (err: unknown) => errors.push(err))
    log.on('event', () => {
      throw new Error('boom')
    })
    await expect(log.append({ actor: 'u', kind: 'error', text: 't' })).resolves.toMatchObject({
      seq: 1
    })
    expect(errors).toHaveLength(1)
    expect(await log.list()).toHaveLength(1)
  })
})

describe('EventLog 增量读取（TK-330）', () => {
  const eventsFile = (): string => join(dir, 'events.jsonl')
  const line = (seq: number, text = 't'): string => JSON.stringify({ seq, ts: '2026-01-01T00:00:00.000Z', actor: 'u', kind: 'error', text }) + '\n'

  it('连续 append：seq 连续不重复，大小只增（缓存命中，不依赖整文件读取）', async () => {
    await writeFile(eventsFile(), line(1) + line(2))
    const log = new EventLog(dir)
    const readSpy: number[] = []
    await log.append({ actor: 'u', kind: 'error', text: 'a' })
    const afterFirst = (await stat(eventsFile())).size
    for (let i = 0; i < 20; i++) readSpy.push((await log.append({ actor: 'u', kind: 'error', text: 'b' })).seq)
    expect(readSpy).toEqual(Array.from({ length: 20 }, (_, i) => i + 4))
    expect((await stat(eventsFile())).size).toBeGreaterThan(afterFirst)
    expect((await log.list()).map((e) => e.seq)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1))
  })

  it('外部直接往文件追加行后，list() 能读到，随后 append 的 seq 接着走', async () => {
    const log = new EventLog(dir)
    await log.append({ actor: 'u', kind: 'error', text: 'a' })
    await appendFile(eventsFile(), line(2, '外部写入') + line(3, '外部写入2'))
    expect((await log.list(1)).map((e) => e.text)).toEqual(['外部写入', '外部写入2'])
    expect((await log.append({ actor: 'u', kind: 'error', text: 'b' })).seq).toBe(4)
  })

  it('另一个实例写过后，本实例 append 读到最新 seq，不重复', async () => {
    const a = new EventLog(dir)
    const b = new EventLog(dir)
    await a.append({ actor: 'u', kind: 'error', text: '1' })
    await b.append({ actor: 'u', kind: 'error', text: '2' })
    await a.append({ actor: 'u', kind: 'error', text: '3' })
    expect((await b.list()).map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('文件被截断 / 替换后重新完整读取', async () => {
    const log = new EventLog(dir)
    for (let i = 0; i < 5; i++) await log.append({ actor: 'u', kind: 'error', text: `e${i}` })
    expect(await log.list()).toHaveLength(5)
    await writeFile(eventsFile(), line(1, '新文件'))
    expect((await log.list()).map((e) => e.text)).toEqual(['新文件'])
    await rm(eventsFile())
    expect(await log.list()).toEqual([])
    expect((await log.append({ actor: 'u', kind: 'error', text: 'x' })).seq).toBe(1)
  })

  it('list 返回副本，改动结果不污染缓存', async () => {
    const log = new EventLog(dir)
    await log.append({ actor: 'u', kind: 'error', text: 'a' })
    const got = await log.list()
    got.length = 0
    got.push({ seq: 99 } as FlagshipEvent)
    expect((await log.list()).map((e) => e.seq)).toEqual([1])
  })

  it('最后一行没有换行结束：能读到，append 先补换行不拼接', async () => {
    await writeFile(eventsFile(), line(1) + line(2).trimEnd())
    const log = new EventLog(dir)
    expect((await log.list()).map((e) => e.seq)).toEqual([1, 2])
    expect((await log.append({ actor: 'u', kind: 'error', text: 'c' })).seq).toBe(3)
    expect((await new EventLog(dir).list()).map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('增量读到损坏行：报错带行号', async () => {
    const log = new EventLog(dir)
    await log.append({ actor: 'u', kind: 'error', text: 'a' })
    await appendFile(eventsFile(), line(2) + '不是 json\n')
    await expect(log.list()).rejects.toThrow('第 3 行损坏')
  })

  it('多字节字符（中文）不会让字节偏移错位', async () => {
    const log = new EventLog(dir)
    await log.append({ actor: 'u', kind: 'error', text: '中文事件一' })
    await appendFile(eventsFile(), line(2, '外部：中文'))
    await log.append({ actor: 'u', kind: 'error', text: '中文事件三' })
    expect((await log.list()).map((e) => e.text)).toEqual(['中文事件一', '外部：中文', '中文事件三'])
  })
})
