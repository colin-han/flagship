import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { USER_AUTHOR, canComment, unhandledUserComments } from '@flagship/board-core'
import { DELIVERY_PENDING } from '../../../src/shared/comments'

let dir: string
let board: BoardStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'comments-'))
  board = new BoardStore(dir, new EventLog(dir))
  await board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'pm' })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('任务留言', () => {
  it('todo 只记录留言，序号递增', async () => {
    const a = await board.addComment('TK-1', USER_AUTHOR, ' 第一条 ', { delivery: DELIVERY_PENDING })
    const b = await board.addComment('TK-1', USER_AUTHOR, '第二条')
    expect(a.comment).toMatchObject({ n: 1, body: '第一条', delivery: DELIVERY_PENDING })
    expect(b.comment.n).toBe(2)
    expect((await board.getTask('TK-1')).comments).toHaveLength(2)
  })

  it('空留言被拒绝', async () => {
    await expect(board.addComment('TK-1', USER_AUTHOR, '  ')).rejects.toThrow('留言不能为空')
  })

  it('回复必须指向已有的用户留言，并标记其已处理', async () => {
    await board.addComment('TK-1', USER_AUTHOR, 'q')
    await expect(board.addComment('TK-1', 'w1', 'a', { replyTo: 9 })).rejects.toThrow('没有留言 #9')
    const r = await board.addComment('TK-1', 'w1', 'a', { replyTo: 1 })
    await expect(board.addComment('TK-1', 'w1', 'x', { replyTo: r.comment.n })).rejects.toThrow('不是用户留言')
    expect(unhandledUserComments((await board.getTask('TK-1')).comments ?? [])).toHaveLength(0)
  })

  it('只回了一句（ack）的用户留言仍算未处理；ack 随留言和事件保存（TK-567）', async () => {
    await board.addComment('TK-1', USER_AUTHOR, 'q')
    await board.addComment('TK-1', 'w1', '我先查一下', { replyTo: 1, ack: true })
    const t = await board.getTask('TK-1')
    expect(t.comments?.[1]).toMatchObject({ ack: true, replyTo: 1 })
    expect(unhandledUserComments(t.comments)).toHaveLength(1)
    const log = new EventLog(dir)
    expect((await log.list()).findLast((e) => e.kind === 'task_commented')).toMatchObject({ ack: true })
    await board.addComment('TK-1', 'w1', '查到了', { replyTo: 1 })
    expect(unhandledUserComments((await board.getTask('TK-1')).comments)).toHaveLength(0)
  })

  it('接受前的待送达留言在接受时改为随接受送达', async () => {
    await board.addComment('TK-1', USER_AUTHOR, 'q', { delivery: DELIVERY_PENDING })
    await board.dispatchTask('TK-1', 'w1')
    await board.claimTask('TK-1', 'w1', 'task/TK-1-t')
    await board.markCommentsDelivered('TK-1', 'w1')
    expect((await board.getTask('TK-1')).comments?.[0]?.delivery).toBe('已在接受任务时送达 w1')
  })

  it('改名前写下的「待认领后送达」留言同样在接受时改为随接受送达', async () => {
    await board.addComment('TK-1', USER_AUTHOR, 'q', { delivery: '待认领后送达' })
    await board.dispatchTask('TK-1', 'w1')
    await board.claimTask('TK-1', 'w1', 'task/TK-1-t')
    await board.markCommentsDelivered('TK-1', 'w1')
    expect((await board.getTask('TK-1')).comments?.[0]?.delivery).toBe('已在接受任务时送达 w1')
  })

  it('留言按状态开闭：review 起关闭，打回后重新开放', async () => {
    await board.dispatchTask('TK-1', 'w1')
    await board.claimTask('TK-1', 'w1', 'task/TK-1-t')
    await board.updateTask('TK-1', 'w1', { status: 'review' })
    await expect(board.addComment('TK-1', USER_AUTHOR, 'late')).rejects.toThrow('留言已关闭')
    await board.updateTask('TK-1', 'w1', { status: 'rejected' })
    await expect(board.addComment('TK-1', USER_AUTHOR, 'again')).resolves.toBeDefined()
  })

  it('canComment 只对 todo / claimed / in_progress / rejected 开放', () => {
    for (const s of ['todo', 'in_progress', 'rejected'] as const) expect(canComment(s)).toBe(true)
    for (const s of ['review', 'merged', 'done', 'cancelled'] as const) expect(canComment(s)).toBe(false)
  })
})
