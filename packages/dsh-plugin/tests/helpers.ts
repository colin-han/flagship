import { MemoryKvTable } from '../src/kv'
import { KeyedMutex } from '../src/mutex'
import { DomainStorage, type BoardTables } from '../src/storage'
import { WorkspaceBoard } from '../src/board'

export const memoryTables = (): BoardTables => ({ discussions: new MemoryKvTable(), tasks: new MemoryKvTable(), phases: new MemoryKvTable(), events: new MemoryKvTable() })

/** 固定时钟：每次调用前进一分钟，讨论记录的时间可预期。 */
export function stepClock(start = '2026-12-13T08:00:00.000Z'): () => Date {
  let t = new Date(start).getTime()
  return () => {
    const d = new Date(t)
    t += 60_000
    return d
  }
}

export function makeBoards(tables: BoardTables = memoryTables()): { tables: BoardTables; boardFor: (ws: string) => WorkspaceBoard } {
  const mutex = new KeyedMutex()
  const clock = stepClock()
  const cache = new Map<string, WorkspaceBoard>()
  return {
    tables,
    boardFor: (ws) => {
      let b = cache.get(ws)
      if (!b) {
        b = new WorkspaceBoard(new DomainStorage(tables, ws, clock), mutex, clock)
        cache.set(ws, b)
      }
      return b
    }
  }
}
