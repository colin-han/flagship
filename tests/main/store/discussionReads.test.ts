import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { isDiscussionUnread } from '../../../src/shared/discussionReads'

let dir: string
let board: BoardStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reads-'))
  board = new BoardStore(dir, new EventLog(dir))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const create = (title: string, needsUser = false): Promise<{ id: string }> => board.createDiscussion({ title, body: '问题', needsUser, createdBy: 'architect' })
const unread = async (id: string): Promise<boolean> => isDiscussionUnread(await board.getDiscussion(id), await board.discussionReads())

describe('讨论已读状态（TK-306）', () => {
  it('首次启用迁移：现有讨论除 needs-user 外都视为已读，并落盘', async () => {
    const a = await create('讨论中')
    const b = await create('等回答', true)
    expect(await unread(a.id)).toBe(false)
    expect(await unread(b.id)).toBe(true)
    expect(JSON.parse(await readFile(join(dir, 'discussion-reads.json'), 'utf8'))).toMatchObject({ version: 1, reads: { [a.id]: 0 } })
  })

  it('迁移之后新建的 agent 讨论是未读；标为已读后不再未读，重复标记不算变化', async () => {
    await create('旧')
    await board.discussionReads()
    const d = await create('新')
    expect(await unread(d.id)).toBe(true)
    expect(await board.markDiscussionRead(d.id)).toBe(true)
    expect(await unread(d.id)).toBe(false)
    expect(await board.markDiscussionRead(d.id)).toBe(false)
  })

  it('agent 回复产生未读，用户回复不产生；标为未读后恢复', async () => {
    const d = await create('x')
    await board.markDiscussionRead(d.id)
    await board.replyDiscussion(d.id, 'user', '用户回复')
    expect(await unread(d.id)).toBe(false)
    await board.replyDiscussion(d.id, 'flagship-worker-1', 'agent 回复')
    expect(await unread(d.id)).toBe(true)
    await board.markDiscussionRead(d.id)
    expect(await unread(d.id)).toBe(false)
    expect(await board.markDiscussionUnread(d.id)).toBe(true)
    expect(await unread(d.id)).toBe(true)
  })

  it('已读文件损坏：按首次启用重新迁移，不抛错', async () => {
    const d = await create('x')
    await board.discussionReads()
    await writeFile(join(dir, 'discussion-reads.json'), '{坏了')
    expect(await board.discussionReads()).toEqual({ [d.id]: 0 })
  })

  it('讨论不存在：标记抛错', async () => {
    await expect(board.markDiscussionRead('D-99')).rejects.toThrow('D-99')
  })
})
