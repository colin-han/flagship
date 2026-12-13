import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkStorageContract } from '@flagship/board-core'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'

/** BoardStore 作为看板核心包的 StoragePort 实现（D-108 M0 / TK-503）。 */
let dir: string
let events: EventLog
let board: BoardStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'board-port-'))
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('BoardStore 实现 StoragePort', () => {
  it('满足存储契约（文件落盘、按编号排序、不存在抛错、事件可读回）', async () => {
    await checkStorageContract(board, () => events.list())
  })

  it('put 覆盖已有文件、新建按 <id>-<slug>.md 命名，与业务方法创建的文件互通', async () => {
    const t = await board.createTask({ title: 'Hello World', body: '## 背景\n', priority: 'P1', createdBy: 'user', level: 3 })
    await board.putTask({ ...t, title: '改名后' })
    await board.putTask({ ...t, id: 'TK-9', title: 'New One' })
    expect((await readdir(join(dir, 'tasks'))).sort()).toEqual([`${t.id}-hello-world.md`, 'TK-9-new-one.md'])
    expect((await board.getTask(t.id)).title).toBe('改名后')
    // 业务方法照常作用在 put 写入的任务上
    await board.updateTask('TK-9', 'user', { status: 'cancelled' })
    expect((await board.getTask('TK-9')).status).toBe('cancelled')
  })
})
