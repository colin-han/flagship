import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseDiscussionBody, type DiscussionEntry } from '@flagship/board-core'
import { TaskDiscussionSync, architectFinishMessage, assigneeRepliedSince, finishKindOfEvent, finishRecord, isFinishRecord } from '../../../src/main/project/taskDiscussionSync'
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
let failOn: string | undefined

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tdsync-'))
  board = new BoardStore(dir, new EventLog(dir))
  calls = []
  logs = []
  architect = 'p-architect'
  failOn = undefined
  sync = new TaskDiscussionSync({
    board: {
      listDiscussions: () => board.listDiscussions(),
      replyDiscussion: (id, actor, body) => {
        if (id === failOn) return Promise.reject(new Error('写入失败'))
        return board.replyDiscussion(id, actor, body)
      }
    },
    appActor: 'flagship',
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

describe('任务 → 讨论同步：自动记录与叫醒 Architect（本机看板 D-10 / TK-62）', () => {
  it('合并：每条关联讨论（任何状态）各写一条 app 的「已合并」；讨论状态不变；重复的事件不写第二条', async () => {
    await discussionIn('D-1')
    await discussionIn('D-2', 'settled')
    await discussionIn('D-3', 'closed')
    const t = await taskIn('merged', 'w', ['D-1', 'D-2', 'D-3'], '调研结论')
    expect(await sync.onFinished(t, 'merged')).toEqual({ recorded: ['D-1', 'D-2', 'D-3'], notified: ['p-architect'] })
    for (const id of ['D-1', 'D-2', 'D-3']) {
      const d = await board.getDiscussion(id)
      expect(bodiesBy(d, 'flagship')).toEqual([finishRecord(t, 'merged')])
      expect(finishRecord(t, 'merged')).toBe(`${t.id}《调研结论》已合并`)
    }
    expect((await board.getDiscussion('D-1')).status).toBe('discussing')
    expect((await board.getDiscussion('D-2')).status).toBe('settled')
    expect((await board.getDiscussion('D-3')).status).toBe('closed')
    // 事件重放：不重复写、不重复叫醒
    calls.length = 0
    expect(await sync.onFinished(t, 'merged')).toEqual({ recorded: [], notified: [] })
    expect(calls).toEqual([])
    for (const id of ['D-1', 'D-2', 'D-3']) expect(await appEntries(id)).toEqual([finishRecord(t, 'merged')])
  })

  it('标记完成：写「已标记完成」；与「已合并」分别去重', async () => {
    await discussionIn('D-1')
    const t = await taskIn('done', 'w', ['D-1'], '数据导入')
    expect(await sync.onFinished(t, 'done')).toEqual({ recorded: ['D-1'], notified: [] })
    expect(await appEntries('D-1')).toEqual([`${t.id}《数据导入》已标记完成`])
    expect(await sync.onFinished(t, 'done')).toEqual({ recorded: [], notified: [] })
    expect(await appEntries('D-1')).toEqual([`${t.id}《数据导入》已标记完成`])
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

  it('只关联开着的讨论：只写记录，不叫醒 Architect', async () => {
    await discussionIn('D-1', 'needs-user')
    const t = await taskIn('done', 'w', ['D-1'])
    await sync.onFinished(t, 'done')
    expect(calls).toEqual([])
    expect(await appEntries('D-1')).toEqual([finishRecord(t, 'done')])
  })

  it('负责人就是 Architect（自己执行的任务）：写记录，但不给 Architect 发消息', async () => {
    await discussionIn('D-1', 'settled')
    const t = await taskIn('merged', 'p-architect', ['D-1'])
    expect(await sync.onFinished(t, 'merged')).toEqual({ recorded: ['D-1'], notified: [] })
    expect(calls).toEqual([])
  })

  it('项目没有 Architect 会话：跳过叫醒，不报错', async () => {
    architect = undefined
    await discussionIn('D-1', 'settled')
    const t = await taskIn('merged', 'w', ['D-1'])
    expect(await sync.onFinished(t, 'merged')).toEqual({ recorded: ['D-1'], notified: [] })
    expect(calls).toEqual([])
  })

  it('被取消的任务不写记录也不叫醒；被打回、没有关联讨论的同样什么都不做', async () => {
    await discussionIn('D-1', 'settled')
    const cancelled = await taskIn('cancelled', 'w', ['D-1'])
    expect(await sync.onFinished(cancelled, 'merged')).toEqual({ recorded: [], notified: [] })
    expect(await sync.onFinished(cancelled, 'done')).toEqual({ recorded: [], notified: [] })
    const rejected = await taskIn('rejected', 'w', ['D-1'])
    expect(await sync.onFinished(rejected, 'merged')).toEqual({ recorded: [], notified: [] })
    const none = await taskIn('done', 'w', [])
    expect(await sync.onFinished(none, 'done')).toEqual({ recorded: [], notified: [] })
    expect(await appEntries('D-1')).toEqual([])
    expect(calls).toEqual([])
  })

  it('部分写失败只记日志，不抛错：其余照常记录并叫醒；重放补写失败的记录，不再叫醒', async () => {
    await discussionIn('D-1', 'settled')
    await discussionIn('D-2', 'settled')
    const t = await taskIn('merged', 'w', ['D-1', 'D-2'])
    failOn = 'D-1'
    expect(await sync.onFinished(t, 'merged')).toEqual({ recorded: ['D-2'], notified: ['p-architect'] })
    expect(logs.some((l) => l.includes(`${t.id} → D-1 写讨论记录失败`))).toBe(true)
    expect(await appEntries('D-2')).toEqual([finishRecord(t, 'merged')])
    // 重放：D-2 已记过、D-1 仍写不进 → 不再叫醒（每个任务只发一条）
    calls.length = 0
    expect(await sync.onFinished(t, 'merged')).toEqual({ recorded: [], notified: [] })
    expect(calls).toEqual([])
    // 恢复后重放：补上 D-1，不再重复叫醒
    failOn = undefined
    expect(await sync.onFinished(t, 'merged')).toEqual({ recorded: ['D-1'], notified: [] })
    expect(await appEntries('D-1')).toEqual([finishRecord(t, 'merged')])
  })

  it('纯函数', () => {
    expect(finishKindOfEvent({ kind: 'merge_result', text: '已合并 TK-1' })).toBe('merged')
    expect(finishKindOfEvent({ kind: 'task_updated', text: '更新任务 TK-1：状态 in_progress → done，追加进展' })).toBe('done')
    // 给已完成 / 已合并的任务追加进展不算
    expect(finishKindOfEvent({ kind: 'task_updated', text: '更新任务 TK-1：追加进展' })).toBeUndefined()
    expect(finishKindOfEvent({ kind: 'task_updated', text: '派单 TK-1 → w' })).toBeUndefined()
    expect(finishKindOfEvent({ kind: 'discussion_replied', text: '回复讨论 D-1' })).toBeUndefined()
    expect(finishRecord({ id: 'TK-7', title: '标题' }, 'merged')).toBe('TK-7《标题》已合并')
    expect(isFinishRecord({ author: 'flagship', body: 'TK-7《旧标题》已合并' }, 'TK-7', 'merged', 'flagship')).toBe(true)
    expect(isFinishRecord({ author: 'p-architect', body: 'TK-7《标题》已合并' }, 'TK-7', 'merged', 'flagship')).toBe(false)
    expect(isFinishRecord({ author: 'flagship', body: 'TK-7《标题》已标记完成' }, 'TK-7', 'merged', 'flagship')).toBe(false)
    expect(isFinishRecord({ author: 'flagship', body: 'TK-1《标题》已合并' }, 'TK-1', 'merged', 'flagship')).toBe(true)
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
