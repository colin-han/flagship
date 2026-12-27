import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseDiscussionBody, type DiscussionEntry } from '@flagship/board-core'
import { TaskDiscussionSync, architectFinishMessage, assigneeRepliedSince, finishKindOfEvent, finishRecord } from '../../../src/main/project/taskDiscussionSync'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import type { Discussion, DiscussionStatus, Task } from '../../../src/shared/types'

/** 讨论记录里 app（或指定作者）写的条目正文。 */
const bodiesBy = (d: Pick<Discussion, 'body'>, author: string): string[] =>
  (parseDiscussionBody(d.body)?.entries ?? []).filter((e: DiscussionEntry) => e.author === author).map((e) => e.body)

let dir: string
let board: BoardStore
let calls: string[]
let logs: string[]
let architect: string | undefined
let sync: TaskDiscussionSync

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tdsync-'))
  board = new BoardStore(dir, new EventLog(dir))
  calls = []
  logs = []
  architect = 'p-architect'
  sync = new TaskDiscussionSync({
    board,
    architect: () => architect,
    wake: (n) => void calls.push(`wake ${n}`),
    enqueue: (n, key, text) => void calls.push(`send ${n} ${key} ${text}`),
    log: (m) => void logs.push(m)
  })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** 建讨论并推到指定状态（缺省 discussing / needs-user）。 */
async function discussionIn(id: string, status?: DiscussionStatus): Promise<Discussion> {
  const n = Number(id.slice(2))
  const d = (await board.listDiscussions()).length >= n ? await board.getDiscussion(id) : await board.createDiscussion({ title: `讨论 ${id}`, body: '主题', needsUser: false, createdBy: 'p-architect' })
  if (status === undefined || status === d.status) return d
  if (status === 'closed') {
    await board.replyDiscussion(d.id, 'user', '需求取消了', 'closed')
    return board.getDiscussion(d.id)
  }
  await board.setDiscussionStatus(d.id, 'user', status)
  return board.getDiscussion(d.id)
}

/** 建一个关联 discussions 的任务，派给 assignee（测试派单），推到指定状态。 */
async function taskIn(status: Task['status'], assignee: string, discussions: string[], title = `任务 ${discussions.join('+') || '无'}`): Promise<Task> {
  const t = await board.createTask({ title, body: 'b', priority: 'P1', createdBy: 'p-architect', discussions })
  if (status === 'todo') return t
  await board.dispatchTask(t.id, assignee, '测试派单')
  await board.claimTask(t.id, assignee, `task/${t.id}`)
  if (status === 'in_progress') return board.getTask(t.id)
  if (status === 'done') return board.updateTask(t.id, assignee, { status: 'done' })
  await board.updateTask(t.id, assignee, { status: 'review' })
  if (status === 'review') return board.getTask(t.id)
  if (status === 'rejected') return board.updateTask(t.id, 'p-reviewer', { status: 'rejected' })
  if (status === 'cancelled') return board.updateTask(t.id, 'p-architect', { status: 'cancelled' })
  return board.updateTask(t.id, 'p-reviewer', { status: 'merged' })
}

const appEntries = async (id: string): Promise<string[]> => bodiesBy(await board.getDiscussion(id), 'flagship')

describe('任务 → 讨论同步：把关（本机看板 D-10 / TK-62）', () => {
  it('关联着开着的讨论、负责人没回复过：拒绝，信息写明去哪条讨论回复、回复什么、之后再做什么', async () => {
    await discussionIn('D-1')
    const t = await taskIn('in_progress', 'w', ['D-1'])
    await expect(sync.assertAssigneeReplied(t, 'merge_request')).rejects.toThrow(/TK-\d+ 关联着开着的讨论 D-1，但任务负责人 w 回复过。请先用 discussion_reply\(D-1, …\) 写明结果.*再 merge_request/)
    await expect(sync.assertAssigneeReplied(t, 'task_update')).rejects.toThrow(/再 task_update\(status="done"\)/)
  })

  it('在其中一条开着的关联讨论里回复过就通过；别人的回复、接手之前的回复不算', async () => {
    await discussionIn('D-1')
    await discussionIn('D-2', 'answered')
    const t = await taskIn('in_progress', 'w', ['D-1', 'D-2'])
    // 别人的回复
    await board.replyDiscussion('D-1', 'p-architect', '我来答一句')
    await expect(sync.assertAssigneeReplied(t, 'merge_request')).rejects.toThrow(/D-1、D-2/)
    // 负责人在其中一条里回复
    await board.replyDiscussion('D-2', 'w', '结论：采用方案 A，文档在 docs/plan.md')
    await expect(sync.assertAssigneeReplied(t, 'merge_request')).resolves.toBeUndefined()
    await expect(sync.assertAssigneeReplied(t, 'task_update')).resolves.toBeUndefined()
    // 接手之前的回复不算：重新派单后 dispatchedAt 更新
    const dispatchedAt = new Date(Date.now() + 60_000).toISOString()
    await expect(sync.assertAssigneeReplied({ ...t, dispatchedAt }, 'merge_request')).rejects.toThrow(/D-1、D-2/)
    // 没有 dispatchedAt 时用 createdAt
    await expect(sync.assertAssigneeReplied({ ...t, dispatchedAt: undefined, createdAt: new Date(Date.now() + 60_000).toISOString() }, 'merge_request')).rejects.toThrow(
      /D-1、D-2/
    )
  })

  it('只关联已定论 / 已关闭的讨论，或没有关联讨论：不设关（讨论里没有任何回复也通过）', async () => {
    await discussionIn('D-1', 'settled')
    await discussionIn('D-2', 'closed')
    const d3 = await discussionIn('D-3', 'discussing')
    const t = await taskIn('in_progress', 'w', ['D-1', 'D-2'])
    await expect(sync.assertAssigneeReplied(t, 'merge_request')).resolves.toBeUndefined()
    await expect(sync.assertAssigneeReplied(t, 'task_update')).resolves.toBeUndefined()
    await expect(sync.assertAssigneeReplied(await taskIn('in_progress', 'w', []), 'merge_request')).resolves.toBeUndefined()
    // 挂起等待的讨论也算关联
    const blocked = await board.createTask({ title: '挂起', body: 'b', priority: 'P1', createdBy: 'p-architect' })
    await board.updateTask(blocked.id, 'p-architect', { status: 'blocked', waitFor: { discussions: [d3.id] } })
    const cur = await board.getTask(blocked.id)
    // 挂起等待的讨论也算关联；挂起后负责人被清空，没有人算「回复过」，照常把关
    await expect(sync.assertAssigneeReplied(cur, 'merge_request')).rejects.toThrow(/D-3，但任务还没有负责人，也没有人在里面回复过。请先用 discussion_reply\(D-3, …\)/)
  })
})

describe('任务 → 讨论同步：叫醒 Architect，不往讨论里写消息（本机看板 D-10 / TK-62）', () => {
  it('合并 / 标记完成：任何状态的关联讨论里都不写消息、状态不变；重复的事件不重复叫醒', async () => {
    await discussionIn('D-1')
    await discussionIn('D-2', 'settled')
    await discussionIn('D-3', 'closed')
    for (const kind of ['merged', 'done'] as const) {
      const t = await taskIn(kind, 'w', ['D-1', 'D-2', 'D-3'])
      calls.length = 0
      expect(await sync.onFinished(t, kind)).toEqual(['p-architect'])
      expect(calls).toHaveLength(2)
      expect(await sync.onFinished(t, kind)).toEqual([])
      expect(calls).toHaveLength(2)
    }
    for (const id of ['D-1', 'D-2', 'D-3']) expect(await appEntries(id)).toEqual([])
    expect((await board.getDiscussion('D-1')).status).toBe('discussing')
    expect((await board.getDiscussion('D-2')).status).toBe('settled')
    expect((await board.getDiscussion('D-3')).status).toBe('closed')
  })

  it('叫醒 Architect：先唤醒再发一条消息，列出全部已定论 / 已关闭的关联讨论；开着的讨论不列入', async () => {
    await discussionIn('D-1')
    await discussionIn('D-2', 'settled')
    await discussionIn('D-3', 'settled')
    await discussionIn('D-4', 'closed')
    const t = await taskIn('merged', 'w', ['D-1', 'D-2', 'D-3', 'D-4'], '调研结论')
    await sync.onFinished(t, 'merged')
    expect(calls).toEqual([
      'wake p-architect',
      `send p-architect task-discussion-finish:${t.id}:merged ${architectFinishMessage(t, 'merged', ['D-2', 'D-3', 'D-4'])}`
    ])
    expect(calls[1]).toContain(`[flagship-event] ${t.id}《调研结论》已合并：它关联的讨论 D-2、D-3、D-4 已定论或已关闭。请在每条讨论里用 discussion_reply 回一句执行结果（不改变讨论状态、不改主题）。`)
  })

  it('只关联开着的讨论：不叫醒 Architect', async () => {
    await discussionIn('D-1', 'needs-user')
    const t = await taskIn('done', 'w', ['D-1'])
    await sync.onFinished(t, 'done')
    expect(calls).toEqual([])
  })

  it('负责人就是 Architect（自己执行的任务）：不给 Architect 发消息', async () => {
    await discussionIn('D-1', 'settled')
    const t = await taskIn('merged', 'p-architect', ['D-1'])
    expect(await sync.onFinished(t, 'merged')).toEqual([])
    expect(calls).toEqual([])
  })

  it('项目没有 Architect 会话：跳过叫醒，不报错', async () => {
    architect = undefined
    await discussionIn('D-1', 'settled')
    const t = await taskIn('merged', 'w', ['D-1'])
    expect(await sync.onFinished(t, 'merged')).toEqual([])
    expect(calls).toEqual([])
  })

  it('被取消的任务不叫醒；被打回、没有关联讨论的同样什么都不做', async () => {
    await discussionIn('D-1', 'settled')
    const cancelled = await taskIn('cancelled', 'w', ['D-1'])
    expect(await sync.onFinished(cancelled, 'merged')).toEqual([])
    expect(await sync.onFinished(cancelled, 'done')).toEqual([])
    const rejected = await taskIn('rejected', 'w', ['D-1'])
    expect(await sync.onFinished(rejected, 'merged')).toEqual([])
    const none = await taskIn('done', 'w', [])
    expect(await sync.onFinished(none, 'done')).toEqual([])
    expect(await appEntries('D-1')).toEqual([])
    expect(calls).toEqual([])
  })

  it('纯函数', () => {
    expect(finishKindOfEvent({ kind: 'merge_result', text: '已合并 TK-1' })).toBe('merged')
    expect(finishKindOfEvent({ kind: 'task_updated', text: '更新任务 TK-1：状态 in_progress → done，追加进展' })).toBe('done')
    // 给已完成 / 已合并的任务追加进展不算
    expect(finishKindOfEvent({ kind: 'task_updated', text: '更新任务 TK-1：追加进展' })).toBeUndefined()
    expect(finishKindOfEvent({ kind: 'task_updated', text: '派单 TK-1 → w' })).toBeUndefined()
    expect(finishKindOfEvent({ kind: 'discussion_replied', text: '回复讨论 D-1' })).toBeUndefined()
    expect(finishRecord({ id: 'TK-7', title: '标题' }, 'merged')).toBe('TK-7《标题》已合并')
    expect(
      assigneeRepliedSince(
        { body: '主题\n\n## 讨论记录\n\n### 2026-01-02 03:04 · w\n\n结论\n\n### 2026-01-02 03:05 · p-architect\n\n好的' },
        'w',
        new Date(2026, 0, 2, 3, 4).toISOString()
      )
    ).toBe(true)
    expect(assigneeRepliedSince({ body: '主题' }, 'w', new Date().toISOString())).toBe(false)
    expect(assigneeRepliedSince({ body: '主题\n\n## 讨论记录\n\n### 2026-01-02 03:04 · w\n\n结论' }, undefined, new Date(2025, 0, 1).toISOString())).toBe(false)
  })
})
