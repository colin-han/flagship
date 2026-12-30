import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isMergedTransition, recordMerged } from '../../../src/main/project/mergeRecord'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { FlagshipEvent } from '../../../src/shared/types'

describe('任务变为 merged 的事件（TK-689）', () => {
  let dir: string
  let events: EventLog
  let board: BoardStore
  const seen: FlagshipEvent[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'flagship-merged-event-'))
    events = new EventLog(dir)
    board = new BoardStore(dir, events)
    seen.length = 0
    events.on('event', (e: FlagshipEvent) => seen.push(e))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const inReview = async (): Promise<string> => {
    const t = await board.createTask({ title: 't', body: 'b', priority: 'P1', level: 3, createdBy: 'a' })
    await board.dispatchTask(t.id, 'a')
    await board.updateTask(t.id, 'a', { status: 'review' })
    return t.id
  }
  const merged = (): number => seen.filter(isMergedTransition).length

  it('直接把任务标为已合并：触发一次；之后的更新不再触发', async () => {
    const id = await inReview()
    await board.updateTask(id, 'a', { status: 'merged' })
    await board.updateTask(id, 'a', { note: '状态 review → merged' })
    expect(merged()).toBe(1)
  })

  it('记录合并结果（merge_result）同样只触发一次', async () => {
    await recordMerged({ board, events }, 'a', { taskId: await inReview() })
    expect(seen.some((e) => e.kind === 'merge_result')).toBe(true)
    expect(merged()).toBe(1)
  })
})
