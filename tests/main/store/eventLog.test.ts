import { mkdtemp, rm } from 'node:fs/promises'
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
})
