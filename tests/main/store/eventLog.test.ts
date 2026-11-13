import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
