import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { DiscussionTaskSync, discussionConclusion, textConclusion } from '../../../src/main/project/discussionTaskSync'
import type { Task, TaskStatus } from '../../../src/shared/types'

let dir: string
let board: BoardStore
let calls: string[]
let sync: DiscussionTaskSync

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsync-'))
  board = new BoardStore(dir, new EventLog(dir))
  calls = []
  sync = new DiscussionTaskSync({
    board,
    appActor: 'flagship',
    reviewer: () => 'p-reviewer',
    wake: (n) => void calls.push(`wake ${n}`),
    enqueue: (n, key, text) => void calls.push(`send ${n} ${key.split(':').slice(0, 4).join(':')} ${text}`),
    log: () => undefined
  })
  // 与 contextFactory 相同：text 主题（D-7）没有结论段，定论那条回复就是结论
  board.afterSettle = async (d, _actor, reply) => {
    await sync.onSettled(d, (await discussionConclusion(board, d)) ?? textConclusion(d, reply))
  }
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** 建一个关联 D-1 的任务并把它推到指定状态（负责人 = assignee）。 */
async function taskIn(status: TaskStatus, assignee?: string): Promise<Task> {
  const t = await board.createTask({ title: `in-${status}`, body: 'b', priority: 'P1', createdBy: 'p-architect', discussions: ['D-1'] })
  if (status === 'todo') return t
  if (status === 'blocked') return board.updateTask(t.id, 'p-architect', { status: 'blocked', waitFor: { reason: '等' } })
  if (status === 'cancelled') return board.updateTask(t.id, 'p-architect', { status: 'cancelled' })
  await board.dispatchTask(t.id, assignee ?? 'w', '测试派单')
  await board.claimTask(t.id, assignee ?? 'w', `task/${t.id}`)
  if (status === 'in_progress') return board.getTask(t.id)
  await board.updateTask(t.id, assignee ?? 'w', { status: 'review' })
  if (status === 'review') return board.getTask(t.id)
  if (status === 'rejected') return board.updateTask(t.id, 'p-reviewer', { status: 'rejected' })
  return board.updateTask(t.id, 'p-reviewer', { status: 'merged' })
}

const lastNote = async (id: string): Promise<string> => (await board.getTask(id)).body.trimEnd().split('\n- ').at(-1) ?? ''

describe('讨论 → 任务同步（D-95，TK-468）', () => {
  it('用户回复：只同步到关联的未收尾任务（todo / in_progress / review / rejected / blocked），已合并 / 取消的不动；没关联的不动', async () => {
    await board.createDiscussion({ title: '方案', body: '主题', needsUser: false, createdBy: 'p-architect' })
    const todo = await taskIn('todo')
    const doing = await taskIn('in_progress', 'w1')
    const review = await taskIn('review', 'w2')
    const rejected = await taskIn('rejected', 'w3')
    const blocked = await taskIn('blocked')
    const merged = await taskIn('merged', 'w4')
    const cancelled = await taskIn('cancelled')
    const other = await board.createTask({ title: 'other', body: 'b', priority: 'P1', createdBy: 'p-architect' })
    const mergedBody = (await board.getTask(merged.id)).body

    const done = await sync.onUserReply({ id: 'D-1', title: '方案' }, '改成 B\n第二行')
    expect(done.sort()).toEqual([todo.id, doing.id, review.id, rejected.id, blocked.id].sort())
    expect(await lastNote(doing.id)).toMatch(/· flagship：用户在 D-1 回复：\n {2}> 改成 B\n {2}> 第二行$/)
    expect((await board.getTask(merged.id)).body).toBe(mergedBody)
    expect((await board.getTask(cancelled.id)).body).not.toContain('用户在 D-1 回复')
    expect((await board.getTask(other.id)).body).not.toContain('用户在 D-1 回复')
  })

  it('通知：有负责人的先唤醒再投递（带任务号与讨论号）；review 中的负责人与 reviewer 都通知；没负责人的只记进展', async () => {
    await board.createDiscussion({ title: '方案', body: '主题', needsUser: false, createdBy: 'p-architect' })
    const doing = await taskIn('in_progress', 'w1')
    const review = await taskIn('review', 'w2')
    await taskIn('todo')
    await sync.onUserReply({ id: 'D-1', title: '方案' }, '补充')
    expect(calls.filter((c) => c.startsWith('wake'))).toEqual(['wake w1', 'wake w2', 'wake p-reviewer'])
    const sends = calls.filter((c) => c.startsWith('send'))
    expect(sends).toHaveLength(3)
    expect(sends[0]).toContain(`send w1 discussion-sync:reply:D-1:${doing.id}`)
    expect(sends[0]).toContain(`已记入你负责的 ${doing.id} 的进展记录`)
    expect(sends[1]).toContain(`send w2 discussion-sync:reply:D-1:${review.id}`)
    expect(sends[2]).toContain(`send p-reviewer discussion-sync:reply:D-1:${review.id}-review`)
    expect(sends[2]).toContain(`${review.id} 正在 review`)
    // 唤醒在投递之前
    expect(calls.indexOf('wake w1')).toBeLessThan(calls.findIndex((c) => c.startsWith('send w1')))
  })

  it('定论：md 主题的结论段追加到关联任务并通知负责人；只在进入 settled 时触发一次', async () => {
    await board.createDiscussion({ title: '方案', body: '背景\n\n## 结论\n\n- 采用 A\n- 不做 C\n\n## 附录\n略', needsUser: false, createdBy: 'p-architect' })
    const doing = await taskIn('in_progress', 'w1')
    await board.replyDiscussion('D-1', 'p-architect', '定论', 'settled')
    expect(await lastNote(doing.id)).toMatch(/flagship：D-1 已定论，结论：\n {2}> - 采用 A\n {2}> - 不做 C$/)
    expect(calls.some((c) => c.startsWith('send w1 discussion-sync:settled:D-1'))).toBe(true)
    calls.length = 0
    await board.replyDiscussion('D-1', 'p-architect', '再补一句', 'settled')
    await board.setDiscussionStatus('D-1', 'user', 'settled')
    expect(calls).toEqual([])
    // 重新打开后再定论：再同步一次（用户在界面上直接定论也走这里）
    await board.setDiscussionStatus('D-1', 'p-architect', 'discussing')
    await board.setDiscussionStatus('D-1', 'user', 'settled')
    expect(calls.filter((c) => c.startsWith('send'))).toHaveLength(1)
  })

  it('定论：没有结论段时记一条提示；html 主题读主文件里的 <h2>结论</h2>', async () => {
    await board.createDiscussion({ title: '无结论', body: '只有背景', needsUser: false, createdBy: 'p-architect' })
    const t = await taskIn('todo')
    await board.setDiscussionStatus('D-1', 'user', 'settled')
    expect(await lastNote(t.id)).toContain('D-1 已定论（主题里没有「结论」段')

    const d2 = await board.createDiscussion({ title: 'html', body: '摘要', needsUser: false, createdBy: 'p-architect' })
    await board.updateTopic(d2.id, 'p-architect', { format: 'html', files: [{ path: 'index.html', content: '<h1>标题</h1><p>正文</p><h2>结论</h2><ul><li>做 A</li><li>不做 B</li></ul>' }] }, '改 html')
    expect(await discussionConclusion(board, await board.getDiscussion(d2.id))).toBe('- 做 A\n- 不做 B')
  })

  it('text 主题（D-7）定论：不要求结论段，定论那条回复作为结论记进关联任务；只改状态定论时记一条提示', async () => {
    const d = await board.createDiscussion({ title: '代码', body: '', needsUser: false, createdBy: 'p-architect' })
    await board.updateTopic(d.id, 'p-architect', { format: 'text', content: 'export const a = 1\n' }, '改成 text')
    expect(await discussionConclusion(board, await board.getDiscussion(d.id))).toBeUndefined()
    expect(textConclusion(await board.getDiscussion(d.id), '  保留 a 的导出\n去掉 b  ')).toBe('定论回复：保留 a 的导出\n去掉 b')
    const t = await taskIn('todo')
    await board.replyDiscussion(d.id, 'p-architect', '保留 a 的导出\n去掉 b', 'settled')
    expect((await board.getDiscussion(d.id)).status).toBe('settled')
    expect(await lastNote(t.id)).toContain('D-1 已定论，结论：')
    expect(await lastNote(t.id)).toContain('定论回复：保留 a 的导出')
    expect(await lastNote(t.id)).toContain('> 去掉 b')
    // 只改状态定论（没有回复）
    const d2 = await board.createDiscussion({ title: '代码 2', body: '', needsUser: false, createdBy: 'p-architect' })
    await board.updateTopic(d2.id, 'p-architect', { format: 'text', content: 'x' }, '改成 text')
    const t2 = await board.createTask({ title: '关联 2', body: 'b', priority: 'P1', createdBy: 'p-architect', discussions: [d2.id] })
    await board.setDiscussionStatus(d2.id, 'user', 'settled')
    expect(await lastNote(t2.id)).toContain('已定论（文本主题不带「结论」段，详见讨论记录）')
  })
})
