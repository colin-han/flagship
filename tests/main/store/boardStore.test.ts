import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ALLOWED_TRANSITIONS,
  BoardStore,
  InvalidTransitionError,
  slugify
} from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'

let dir: string
let events: EventLog
let board: BoardStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'board-'))
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const mk = (title = 'T'): Promise<{ id: string }> =>
  board.createTask({ title, body: 'b', priority: 'P1', createdBy: 'pm' })

describe('tasks', () => {
  it('concurrent creates get unique ids', async () => {
    const tasks = await Promise.all(Array.from({ length: 10 }, () => mk()))
    expect(new Set(tasks.map((t) => t.id))).toEqual(
      new Set(Array.from({ length: 10 }, (_, i) => `TK-${i + 1}`))
    )
    expect(await board.listTasks()).toHaveLength(10)
  })

  it('second claim is rejected', async () => {
    await mk('x')
    const t = await board.claimTask('TK-1', 'w1', 'task/TK-1-x')
    // 认领即开工：直接进入 in_progress（TK-48）
    expect(t).toMatchObject({ status: 'in_progress', assignee: 'w1', branch: 'task/TK-1-x' })
    await expect(board.claimTask('TK-1', 'w2', 'b')).rejects.toBeInstanceOf(InvalidTransitionError)
    expect((await board.getTask('TK-1')).assignee).toBe('w1')
  })

  it('updateTask cannot set claimed (must go through task_claim); same-status no-ops still allowed', async () => {
    await mk()
    await expect(board.updateTask('TK-1', 'w', { status: 'claimed' })).rejects.toBeInstanceOf(InvalidTransitionError)
    await expect(board.updateTask('TK-1', 'w', { status: 'claimed' })).rejects.toThrow(/task_claim/)
    const t = await board.getTask('TK-1')
    expect(t.status).toBe('todo')
    expect(t.assignee).toBeUndefined()
    await board.claimTask('TK-1', 'w', 'task/TK-1-t')
    await expect(board.updateTask('TK-1', 'w', { status: 'claimed', note: 'n' })).rejects.toThrow(/task_claim/)
    // 认领即开工（TK-48）：claimTask 后已是 in_progress；之后也不能经 task_update 退回 claimed
    expect((await board.updateTask('TK-1', 'w', { note: 'progress' })).status).toBe('in_progress')
    expect((await board.updateTask('TK-1', 'w', { status: 'in_progress', note: 'again' })).status).toBe('in_progress')
  })

  it('InvalidTransitionError message names id, from and to', async () => {
    await mk()
    await expect(board.updateTask('TK-1', 'a', { status: 'merged' })).rejects.toThrow(
      /TK-1.*todo.*merged/
    )
  })

  it('merged task cannot be cancelled; others can', async () => {
    await mk()
    await board.claimTask('TK-1', 'w', 'b')
    await board.updateTask('TK-1', 'w', { status: 'in_progress' })
    await board.updateTask('TK-1', 'w', { status: 'review' })
    await board.updateTask('TK-1', 'pm', { status: 'merged' })
    await expect(board.updateTask('TK-1', 'pm', { status: 'cancelled' })).rejects.toBeInstanceOf(
      InvalidTransitionError
    )
    await mk()
    expect((await board.updateTask('TK-2', 'pm', { status: 'cancelled' })).status).toBe('cancelled')
    expect(ALLOWED_TRANSITIONS.merged).toEqual(['released']) // 只允许 app 内部触发
  })

  it('认领即开工：claimTask 直接进入 in_progress，进展记录与事件写明"认领并开始执行"（TK-48）', async () => {
    await mk()
    const t = await board.claimTask('TK-1', 'w', 'task/TK-1-t')
    expect(t.status).toBe('in_progress')
    expect(t.body).toMatch(/· w：认领并开始执行/)
    const last = (await events.list()).at(-1)
    expect(last).toMatchObject({ kind: 'task_updated', ref: 'TK-1', actor: 'w' })
    expect(last?.text).toContain('并开始执行')
    expect(last?.text).toContain('todo → in_progress')
    // 之后不需要再单独 task_update(in_progress)：同状态更新是无害的空操作
    expect((await board.updateTask('TK-1', 'w', { status: 'in_progress' })).status).toBe('in_progress')
    expect((await board.updateTask('TK-1', 'w', { status: 'review' })).status).toBe('review')
  })

  it('历史数据里的 claimed 仍可按原迁移规则继续：→ in_progress / done / cancelled，不能直接 review', async () => {
    expect(ALLOWED_TRANSITIONS.claimed).toEqual(['in_progress', 'done', 'cancelled'])
    expect(ALLOWED_TRANSITIONS.todo).toContain('claimed') // 类型与迁移表保留，只是新流程不再产生
    for (const [i, to] of (['in_progress', 'done', 'cancelled'] as const).entries()) {
      await mk()
      const id = `TK-${i + 1}`
      // 直接改写任务文件，造一个历史 claimed 任务
      const file = (await readdir(join(dir, 'tasks'))).find((f) => f.startsWith(`${id}-`)) as string
      const path = join(dir, 'tasks', file)
      await writeFile(path, (await readFile(path, 'utf8')).replace('status: todo', 'status: claimed'))
      expect((await board.getTask(id)).status).toBe('claimed')
      expect((await board.updateTask(id, 'w', { status: to })).status).toBe(to)
    }
    await mk()
    const file = (await readdir(join(dir, 'tasks'))).find((f) => f.startsWith('TK-4-')) as string
    await writeFile(join(dir, 'tasks', file), (await readFile(join(dir, 'tasks', file), 'utf8')).replace('status: todo', 'status: claimed'))
    await expect(board.updateTask('TK-4', 'w', { status: 'review' })).rejects.toBeInstanceOf(InvalidTransitionError)
  })

  it('没有合并请求的任务可从 in_progress / claimed 直接标为 done，done 是终态', async () => {
    await mk()
    await board.claimTask('TK-1', 'w', 'b')
    await board.updateTask('TK-1', 'w', { status: 'in_progress' })
    expect((await board.updateTask('TK-1', 'w', { status: 'done', note: '已发布' })).status).toBe('done')
    await expect(board.updateTask('TK-1', 'w', { status: 'in_progress' })).rejects.toBeInstanceOf(InvalidTransitionError)
    expect(ALLOWED_TRANSITIONS.done).toEqual([])
    await mk()
    await board.claimTask('TK-2', 'w', 'b')
    expect((await board.updateTask('TK-2', 'w', { status: 'done' })).status).toBe('done')
  })

  it('todo / review 不能直接 done；进入过 review 的任务（含被打回后）不能标 done', async () => {
    await mk()
    await expect(board.updateTask('TK-1', 'w', { status: 'done' })).rejects.toBeInstanceOf(InvalidTransitionError)
    await board.claimTask('TK-1', 'w', 'b')
    await board.updateTask('TK-1', 'w', { status: 'in_progress' })
    await board.updateTask('TK-1', 'w', { status: 'review' })
    await expect(board.updateTask('TK-1', 'w', { status: 'done' })).rejects.toBeInstanceOf(InvalidTransitionError)
    await board.updateTask('TK-1', 'r', { status: 'rejected' })
    await board.updateTask('TK-1', 'w', { status: 'in_progress' })
    await expect(board.updateTask('TK-1', 'w', { status: 'done' })).rejects.toThrow(/merge_request/)
    expect((await board.getTask('TK-1')).status).toBe('in_progress')
  })

  it('连续被打回的次数累加（lastRejection 每次写入 +1），合并成功后清零', async () => {
    await mk()
    await board.claimTask('TK-1', 'w', 'b')
    const rej = (): Promise<unknown> => board.updateTask('TK-1', 'r', { status: 'rejected', lastRejection: { reason: 'conflict', at: new Date().toISOString() } })
    await board.updateTask('TK-1', 'w', { status: 'review' })
    await rej()
    expect((await board.getTask('TK-1')).rejectionCount).toBe(1)
    await board.updateTask('TK-1', 'w', { status: 'in_progress' })
    await board.updateTask('TK-1', 'w', { status: 'review' })
    await rej()
    await board.updateTask('TK-1', 'w', { status: 'in_progress' })
    await board.updateTask('TK-1', 'w', { status: 'review' })
    await rej()
    expect((await board.getTask('TK-1')).rejectionCount).toBe(3)
    await board.updateTask('TK-1', 'w', { status: 'review' })
    await board.updateTask('TK-1', 'r', { status: 'merged' })
    expect((await board.getTask('TK-1')).rejectionCount).toBeUndefined()
  })

  it('updateTask 可改优先级与标题，并写入进展记录与事件', async () => {
    await mk('旧标题')
    const t = await board.updateTask('TK-1', 'p-task-manager', { priority: 'P0', title: '  新标题 ' })
    expect(t).toMatchObject({ priority: 'P0', title: '新标题', status: 'todo' })
    expect(t.body).toContain('p-task-manager：优先级 P1 → P0')
    expect(t.body).toContain('标题「旧标题」→「新标题」')
    expect(await board.getTask('TK-1')).toMatchObject({ priority: 'P0', title: '新标题' })
    const last = (await events.list()).at(-1)
    expect(last).toMatchObject({ kind: 'task_updated', ref: 'TK-1', actor: 'p-task-manager' })
    expect(last?.text).toContain('优先级 P1 → P0')
  })

  it('优先级未变化时不写进展；空标题被拒绝', async () => {
    await mk()
    const before = (await board.getTask('TK-1')).body
    const t = await board.updateTask('TK-1', 'x', { priority: 'P1' })
    expect(t.body).toBe(before)
    await expect(board.updateTask('TK-1', 'x', { title: '   ' })).rejects.toThrow('标题不能为空')
  })

  it('claimTask：指定了执行者时只有它能认领', async () => {
    await board.createTask({ title: 'T', body: 'b', priority: 'P1', createdBy: 'pm', worker: 'ui' })
    await expect(board.claimTask('TK-1', 'other', 'b')).rejects.toThrow('TK-1 指定由 ui 执行')
    expect((await board.getTask('TK-1')).status).toBe('todo')
    expect((await board.claimTask('TK-1', 'ui', 'b')).assignee).toBe('ui')
  })

  it('updateTask 修改 / 清除 worker，相同值不留痕', async () => {
    await mk()
    const t1 = await board.updateTask('TK-1', 'pm', { worker: 'ui' })
    expect(t1.worker).toBe('ui')
    const before = t1.body
    expect((await board.updateTask('TK-1', 'pm', { worker: 'ui' })).body).toBe(before)
    const t2 = await board.updateTask('TK-1', 'pm', { worker: '  ' })
    expect(t2.worker).toBeUndefined()
    expect(t2.body).toContain('取消指定执行者（原 ui）')
    expect('worker' in (await board.getTask('TK-1'))).toBe(false)
  })

  it('rejected can go back to review; back to todo only as a release with a reason (TK-88)', async () => {
    await mk()
    await board.claimTask('TK-1', 'w', 'b')
    await board.updateTask('TK-1', 'w', { status: 'in_progress' })
    await board.updateTask('TK-1', 'w', { status: 'review' })
    await board.updateTask('TK-1', 'pm', { status: 'rejected' })
    await expect(board.updateTask('TK-1', 'w', { status: 'todo' })).rejects.toThrow('必须附原因')
    expect((await board.updateTask('TK-1', 'w', { status: 'review' })).status).toBe('review')
    // review 不能直接退回 todo
    await expect(board.updateTask('TK-1', 'w', { status: 'todo', note: 'x' })).rejects.toBeInstanceOf(InvalidTransitionError)
  })

  it('note goes under progress section; conflicts persisted; listTasks filters status', async () => {
    await mk()
    await mk()
    const t = await board.updateTask('TK-1', 'w', { note: '开工了', conflicts: ['a.ts'] })
    expect(t.body).toContain('## 进展记录')
    expect(t.body).toMatch(/· w：开工了/)
    expect((await board.getTask('TK-1')).conflicts).toEqual(['a.ts'])
    await board.claimTask('TK-2', 'w', 'b')
    expect((await board.listTasks('in_progress')).map((x) => x.id)).toEqual(['TK-2'])
    expect(await board.listTasks('claimed')).toEqual([])
  })

  it('ignores lock and tmp files in directory listing', async () => {
    await mk()
    await writeFile(join(dir, 'tasks', 'tasks.lock'), '')
    await writeFile(join(dir, 'tasks', '.TK-1-t.md.tmp-1-ab'), '')
    expect(await board.listTasks()).toHaveLength(1)
    expect((await mk()).id).toBe('TK-2')
    expect(await readdir(join(dir, 'tasks'))).toContain('TK-1-t.md')
  })

  it('every write appends one event with ref', async () => {
    await mk()
    const last = (await events.list()).at(-1)
    expect(last).toMatchObject({ kind: 'task_created', ref: 'TK-1' })
    await board.claimTask('TK-1', 'w', 'b')
    expect((await events.list()).at(-1)).toMatchObject({ kind: 'task_updated', ref: 'TK-1' })
  })
})

describe('discussions', () => {
  it('createDiscussion adds creator to subscribers', async () => {
    const d = await board.createDiscussion({
      title: '要不要用 SQLite',
      body: '问题',
      needsUser: true,
      createdBy: 'architect',
      linkedDocs: ['docs/requirements/a.md']
    })
    expect(d).toMatchObject({ id: 'D-1', status: 'needs-user', subscribers: ['architect'] })
    expect((await board.getDiscussion('D-1')).linkedDocs).toEqual(['docs/requirements/a.md'])
    expect((await events.list()).at(-1)).toMatchObject({ kind: 'discussion_created', ref: 'D-1' })
  })

  it('reply appends record and keeps earlier records; status applies', async () => {
    await board.createDiscussion({ title: 'q', body: 'p', needsUser: false, createdBy: 'a' })
    await board.replyDiscussion('D-1', 'alice', '第一条')
    const d = await board.replyDiscussion('D-1', 'bob', '第二条', 'settled')
    expect(d.status).toBe('settled')
    const re = /### \d{4}-\d{2}-\d{2} \d{2}:\d{2} · alice\n\n第一条[\s\S]*### \d{4}-\d{2}-\d{2} \d{2}:\d{2} · bob\n\n第二条/
    expect((await board.getDiscussion('D-1')).body).toMatch(re)
    expect((await board.listDiscussions('settled')).map((x) => x.id)).toEqual(['D-1'])
    expect((await events.list()).map((e) => e.kind)).toContain('discussion_status')
  })

  it('用户回复（answerIfNeedsUser）：needs-user → answered 并写事件；其他状态不变；显式状态优先；agent 回复不触发', async () => {
    await board.createDiscussion({ title: 'q', body: 'p', needsUser: true, createdBy: 'a' })
    // agent 回复（不带选项）：状态不变
    expect((await board.replyDiscussion('D-1', 'architect', '追问')).status).toBe('needs-user')
    // 用户回复：等待回答 → 已回答
    const d = await board.replyDiscussion('D-1', 'user', '回答', undefined, { answerIfNeedsUser: true })
    expect(d.status).toBe('answered')
    expect((await events.list()).at(-1)).toMatchObject({ kind: 'discussion_status', actor: 'user', text: '讨论 D-1 状态变为 answered' })
    // 已回答再回复：状态不变（不再迁移）
    expect((await board.replyDiscussion('D-1', 'user', '补充', undefined, { answerIfNeedsUser: true })).status).toBe('answered')
    // discussing / settled 的讨论里用户回复：状态不变
    await board.replyDiscussion('D-1', 'architect', 'x', 'discussing')
    expect((await board.replyDiscussion('D-1', 'user', '再说', undefined, { answerIfNeedsUser: true })).status).toBe('discussing')
    // 显式选择优先
    await board.replyDiscussion('D-1', 'architect', 'y', 'needs-user')
    expect((await board.replyDiscussion('D-1', 'user', '定了', 'settled', { answerIfNeedsUser: true })).status).toBe('settled')
  })

  describe('执行时段（TK-103）', () => {
    it('创建时可设（窗口规范化）；不合法的窗口 / 时区被拒绝', async () => {
      const t = await board.createTask({ title: '压测', body: 'b', priority: 'P2', createdBy: 'pm', schedule: { window: '18:00-9:00', tz: 'Asia/Shanghai' } })
      expect(t.schedule).toEqual({ window: '18:00-09:00', tz: 'Asia/Shanghai' })
      expect((await board.getTask(t.id)).schedule).toEqual({ window: '18:00-09:00', tz: 'Asia/Shanghai' }) // 已持久化
      expect((await events.list()).at(-1)?.text).toContain('执行时段 18:00–09:00')
      await expect(board.createTask({ title: 'x', body: 'b', priority: 'P1', createdBy: 'pm', schedule: { window: '25:00-09:00' } })).rejects.toThrow('HH:MM-HH:MM')
    })

    it('updateTask：设置 / 修改 / 清除（null）都写进展；不传不变；认领与释放后保留', async () => {
      const t = await board.createTask({ title: 'x', body: 'b', priority: 'P1', createdBy: 'pm' })
      expect((await board.updateTask(t.id, 'pm', { schedule: { window: '18:00-09:00' } })).schedule).toEqual({ window: '18:00-09:00' })
      const changed = await board.updateTask(t.id, 'pm', { schedule: { window: '20:00-06:00' } })
      expect(changed.body).toContain('执行时段 18:00–09:00 → 20:00–06:00')
      await board.claimTask(t.id, 'w1', 'task/x')
      const released = await board.updateTask(t.id, 'w1', { status: 'todo', note: '窗口结束' })
      expect(released.schedule).toEqual({ window: '20:00-06:00' })
      const kept = await board.updateTask(t.id, 'pm', { priority: 'P0' })
      expect(kept.schedule).toEqual({ window: '20:00-06:00' })
      const cleared = await board.updateTask(t.id, 'pm', { schedule: null })
      expect(cleared.schedule).toBeUndefined()
      expect(cleared.body).toContain('执行时段 20:00–06:00 → 无')
      await expect(board.updateTask(t.id, 'pm', { schedule: { window: 'bad' } })).rejects.toThrow('HH:MM-HH:MM')
    })
  })

  describe('单独修改 / 清除 notBefore（TK-104）', () => {
    const paused = async (notBefore: string): Promise<string> => {
      const t = await board.createTask({ title: '做按钮', body: '## 背景', priority: 'P1', createdBy: 'architect' })
      await board.claimTask(t.id, 'w1', 'task/TK-1-x')
      await board.updateTask(t.id, 'w1', { status: 'todo', note: '用户要求晚点做', notBefore })
      return t.id
    }

    it('todo 任务只传 notBefore：修改；写进展与事件；其余字段（pausedReason / branch）不变', async () => {
      const id = await paused('2099-01-01T00:00:00+08:00')
      const t = await board.updateTask(id, 'tm', { notBefore: '2026-11-17T18:00:00+08:00' })
      expect(t).toMatchObject({ status: 'todo', notBefore: '2026-11-17T10:00:00.000Z', pausedReason: '用户要求晚点做', branch: 'task/TK-1-x' })
      expect(t.body).toContain('notBefore 2098-12-31T16:00:00.000Z → 2026-11-17T10:00:00.000Z')
      expect((await events.list()).at(-1)?.text).toContain('notBefore → 2026-11-17T10:00:00.000Z')
    })

    it('传空字符串：清除 notBefore，进展里写明；已经没有时再清除是无变化', async () => {
      const id = await paused('2099-01-01T00:00:00+08:00')
      const t = await board.updateTask(id, 'tm', { notBefore: '' })
      expect(t.notBefore).toBeUndefined()
      expect(t.body).toContain('→ 无')
      expect((await events.list()).at(-1)?.text).toContain('清除 notBefore')
      const again = await board.updateTask(id, 'tm', { notBefore: '' })
      expect(again.body).toBe(t.body)
    })

    it('非法时间报错；非 todo 状态传 notBefore 明确报错而不是静默忽略', async () => {
      const id = await paused('2099-01-01T00:00:00+08:00')
      await expect(board.updateTask(id, 'tm', { notBefore: 'soon' })).rejects.toThrow('不是合法的 ISO 时间')
      const t = await board.createTask({ title: 'x', body: 'b', priority: 'P1', createdBy: 'a' })
      await board.claimTask(t.id, 'w1', 'task/x')
      await expect(board.updateTask(t.id, 'w1', { notBefore: '2026-11-17T18:00:00+08:00' })).rejects.toThrow('只有 todo 状态的任务可以单独修改 notBefore')
      expect((await board.getTask(t.id)).notBefore).toBeUndefined()
    })

    it('释放时带空 notBefore 等于不设；释放时带 notBefore 不重复写"notBefore 变更"进展', async () => {
      const t = await board.createTask({ title: 'x', body: 'b', priority: 'P1', createdBy: 'a' })
      await board.claimTask(t.id, 'w1', 'task/x')
      const r = await board.updateTask(t.id, 'w1', { status: 'todo', note: '暂停', notBefore: '' })
      expect(r.notBefore).toBeUndefined()
      const t2 = await board.createTask({ title: 'y', body: 'b', priority: 'P1', createdBy: 'a' })
      await board.claimTask(t2.id, 'w1', 'task/y')
      const r2 = await board.updateTask(t2.id, 'w1', { status: 'todo', note: '暂停', notBefore: '2026-11-17T18:00:00+08:00' })
      expect(r2.body.match(/notBefore /g)).toBeNull()
    })
  })

  describe('任务暂停 / 释放（TK-88）', () => {
    const start = async (worker?: string): Promise<string> => {
      const t = await board.createTask({ title: '做按钮', body: '## 背景', priority: 'P1', createdBy: 'architect', ...(worker ? { worker } : {}) })
      await board.claimTask(t.id, 'w1', 'task/TK-1-x')
      return t.id
    }

    it('in_progress → todo：必须附 note；保留 branch 与 worker，清空 assignee，记录原因与 notBefore；写进展与事件', async () => {
      const id = await start('w1')
      await expect(board.updateTask(id, 'w1', { status: 'todo' })).rejects.toThrow('必须附原因')
      const t = await board.updateTask(id, 'w1', { status: 'todo', note: '用户要求 18:00 后再做', notBefore: '2026-11-16T18:00:00+08:00' })
      expect(t).toMatchObject({ status: 'todo', branch: 'task/TK-1-x', worker: 'w1', pausedReason: '用户要求 18:00 后再做', notBefore: '2026-11-16T10:00:00.000Z' })
      expect(t.assignee).toBeUndefined()
      expect(t.body).toContain('用户要求 18:00 后再做')
      expect((await events.list()).at(-1)?.text).toContain('释放：用户要求 18:00 后再做')
    })

    it('notBefore 不是合法时间 → 拒绝；rejected → todo 也允许；review / merged → todo 仍然不允许', async () => {
      const id = await start()
      await expect(board.updateTask(id, 'w1', { status: 'todo', note: 'x', notBefore: 'soon' })).rejects.toThrow('notBefore')
      await board.updateTask(id, 'w1', { status: 'review' })
      await expect(board.updateTask(id, 'w1', { status: 'todo', note: 'x' })).rejects.toThrow()
      await board.updateTask(id, 'reviewer', { status: 'rejected' })
      expect((await board.updateTask(id, 'w1', { status: 'todo', note: '先放一放' })).status).toBe('todo')
    })

    it('恢复：再次 claim 沿用原分支，清除暂停标记', async () => {
      const id = await start()
      await board.updateTask(id, 'w1', { status: 'todo', note: '暂停', notBefore: '2026-11-16T18:00:00Z' })
      const t = await board.claimTask(id, 'w2', 'task/TK-1-new-name')
      expect(t).toMatchObject({ status: 'in_progress', assignee: 'w2', branch: 'task/TK-1-x' })
      expect(t.pausedReason).toBeUndefined()
      expect(t.notBefore).toBeUndefined()
      expect((await events.list()).at(-1)?.text).toContain('沿用已有分支')
    })
  })

  it('reply emits discussion_status only when status changes', async () => {
    await board.createDiscussion({ title: 'q', body: 'p', needsUser: false, createdBy: 'a' })
    const count = async (): Promise<number> => (await events.list()).length
    const before = await count()
    await board.replyDiscussion('D-1', 'x', 'r1', 'discussing')
    expect(await count()).toBe(before + 1)
    await board.replyDiscussion('D-1', 'x', 'r2', 'settled')
    expect(await count()).toBe(before + 3)
  })

  it('throwing event listener does not fail createTask; task exists once', async () => {
    events.on('listenerError', () => undefined)
    events.on('event', () => {
      throw new Error('boom')
    })
    await expect(mk()).resolves.toMatchObject({ id: 'TK-1' })
    expect(await board.listTasks()).toHaveLength(1)
  })

  it('setDiscussionStatus updates status and appends discussion_status event', async () => {
    await board.createDiscussion({ title: 'q', body: 'p', needsUser: true, createdBy: 'a' })
    const d = await board.setDiscussionStatus('D-1', 'user', 'discussing')
    expect(d.status).toBe('discussing')
    expect((await events.list()).at(-1)).toMatchObject({
      kind: 'discussion_status',
      ref: 'D-1',
      actor: 'user'
    })
  })

  it('subscribe is idempotent', async () => {
    await board.createDiscussion({ title: 'q', body: 'p', needsUser: false, createdBy: 'a' })
    await board.subscribe('D-1', 'b')
    expect((await board.subscribe('D-1', 'b')).subscribers).toEqual(['a', 'b'])
  })
})

describe('slugify', () => {
  it('lowercases, replaces non-alnum, truncates, falls back to item', () => {
    expect(slugify('Hello World!')).toBe('hello-world-')
    expect(slugify('中文标题')).toBe('item')
    expect(slugify('a'.repeat(50))).toHaveLength(40)
  })
})

describe('合并信息与发布（TK-67）', () => {
  const toMerged = async (id = 'TK-1', commit?: string): Promise<void> => {
    await board.claimTask(id, 'w', `task/${id}`)
    await board.updateTask(id, 'w', { status: 'review' })
    await board.updateTask(id, 'pm', { status: 'merged', ...(commit ? { mergeCommit: commit } : {}) })
  }

  it('合并时记录 mergedAt 与 mergeCommit', async () => {
    await mk()
    await toMerged('TK-1', 'abc123')
    const t = await board.getTask('TK-1')
    expect(t).toMatchObject({ status: 'merged', mergeCommit: 'abc123' })
    expect(Number.isNaN(Date.parse(t.mergedAt ?? ''))).toBe(false)
  })

  it('recordMergeInfo 回填：只对 merged 生效，不写进展与事件', async () => {
    await mk()
    await mk()
    await toMerged('TK-1')
    const before = (await events.list()).length
    await board.recordMergeInfo('TK-1', { mergeUnknown: true })
    expect((await board.getTask('TK-1')).mergeUnknown).toBe(true)
    await board.recordMergeInfo('TK-1', { mergeCommit: 'deadbeef' })
    expect(await board.getTask('TK-1')).toMatchObject({ mergeCommit: 'deadbeef' })
    expect((await board.getTask('TK-1')).mergeUnknown).toBeUndefined()
    await board.recordMergeInfo('TK-2', { mergeCommit: 'x' }) // todo 任务：忽略
    expect((await board.getTask('TK-2')).mergeCommit).toBeUndefined()
    expect((await events.list()).length).toBe(before)
  })

  it('markReleased：批量迁移 merged → released，写一条合并的 release 事件；非 merged 跳过', async () => {
    await mk()
    await mk()
    await mk()
    await toMerged('TK-1', 'a')
    await toMerged('TK-2', 'b')
    const done = await board.markReleased(['TK-1', 'TK-2', 'TK-3'], 'flagship-app', 'main', 'abc1234')
    expect(done).toEqual(['TK-1', 'TK-2'])
    expect(await board.getTask('TK-1')).toMatchObject({ status: 'released' })
    expect((await board.getTask('TK-1')).releasedAt).toBeDefined()
    expect((await board.getTask('TK-3')).status).toBe('todo')
    const rel = (await events.list()).filter((e) => e.kind === 'release')
    expect(rel).toHaveLength(1)
    expect(rel[0].text).toContain('2 个任务已发布到 main（abc1234）')
    expect(await board.markReleased(['TK-1'], 'flagship-app', 'main', 'abc1234')).toEqual([]) // 已是 released
  })

  it('released 是终态；updateTask 不能把别的状态改成 released（只有 merged 允许）', async () => {
    await mk()
    await expect(board.updateTask('TK-1', 'a', { status: 'released' })).rejects.toBeInstanceOf(InvalidTransitionError)
    expect(ALLOWED_TRANSITIONS.released).toEqual([])
  })
})

describe('讨论 Pin（TK-91）', () => {
  const mkDisc = (): Promise<{ id: string }> => board.createDiscussion({ title: 'D', body: 'b', createdBy: 'architect', needsUser: false })

  it('Pin / 取消 Pin 持久化在 frontmatter，不改 updatedAt，各写一条 discussion_pin 事件', async () => {
    const d = await mkDisc()
    const before = await board.getDiscussion(d.id)
    const pinned = await board.setDiscussionPinned(d.id, 'user', true)
    expect(pinned.pinned).toBe(true)
    expect(pinned.updatedAt).toBe(before.updatedAt)
    expect((await board.listDiscussions()).find((x) => x.id === d.id)?.pinned).toBe(true)
    expect((await board.setDiscussionPinned(d.id, 'user', false)).pinned).toBeUndefined()
    expect((await board.getDiscussion(d.id)).pinned).toBeUndefined()
    const pins = (await events.list()).filter((e) => e.kind === 'discussion_pin')
    expect(pins.map((e) => [e.actor, e.ref, e.text])).toEqual([
      ['user', d.id, `讨论 ${d.id} 已 Pin`],
      ['user', d.id, `讨论 ${d.id} 已取消 Pin`]
    ])
  })

  it('状态没有变化时不写事件；回复 / 改状态不会丢失 Pin', async () => {
    const d = await mkDisc()
    await board.setDiscussionPinned(d.id, 'user', true)
    await board.setDiscussionPinned(d.id, 'user', true)
    await board.setDiscussionPinned(d.id, 'user', false)
    await board.setDiscussionPinned(d.id, 'user', false)
    expect((await events.list()).filter((e) => e.kind === 'discussion_pin')).toHaveLength(2)
    await board.setDiscussionPinned(d.id, 'user', true)
    await board.replyDiscussion(d.id, 'architect', 'hello', 'settled')
    await board.setDiscussionStatus(d.id, 'user', 'discussing')
    expect((await board.getDiscussion(d.id)).pinned).toBe(true)
  })
})

describe('任务依赖 dependsOn（TK-127）', () => {
  const mkDep = (title: string, dependsOn?: string[], worker?: string): Promise<{ id: string }> =>
    board.createTask({ title, body: 'b', priority: 'P1', createdBy: 'pm', ...(dependsOn ? { dependsOn } : {}), ...(worker ? { worker } : {}) })

  it('创建 / 修改：写入 dependsOn 并记进展；不存在、自依赖、循环被拒；空数组清除', async () => {
    await mkDep('A')
    const b = await board.createTask({ title: 'B', body: 'b', priority: 'P1', createdBy: 'pm', dependsOn: ['TK-1'] })
    expect(b.dependsOn).toEqual(['TK-1'])
    await expect(mkDep('C', ['TK-99'])).rejects.toThrow('不存在')
    await expect(board.updateTask('TK-2', 'pm', { dependsOn: ['TK-2'] })).rejects.toThrow('不能依赖自己')
    await expect(board.updateTask('TK-1', 'pm', { dependsOn: ['TK-2'] })).rejects.toThrow('循环')
    expect(await board.getTask('TK-1')).not.toHaveProperty('dependsOn')
    await board.updateTask('TK-2', 'pm', { dependsOn: [] })
    const cleared = await board.getTask('TK-2')
    expect(cleared.dependsOn).toBeUndefined()
    expect(cleared.body).toContain('依赖 TK-1 → 无')
  })

  it('claim 拒绝三种情况：依赖未满足、依赖已取消、未经派单（worker 不是认领者）；满足且已派给自己才能认领', async () => {
    await mkDep('A') // TK-1
    await mkDep('B', ['TK-1']) // TK-2
    await expect(board.claimTask('TK-2', 'w1', 'b')).rejects.toThrow('依赖 TK-1 尚未合并')
    await board.updateTask('TK-2', 'tm', { worker: 'w1' })
    await expect(board.claimTask('TK-2', 'w1', 'b')).rejects.toThrow('依赖 TK-1 尚未合并') // 指定了也要等依赖
    await board.claimTask('TK-1', 'w9', 'task/TK-1-a')
    await board.updateTask('TK-1', 'w9', { status: 'review' })
    await board.updateTask('TK-1', 'rv', { status: 'merged' })
    // 依赖已满足但没派给它
    await board.updateTask('TK-2', 'tm', { worker: '' })
    await expect(board.claimTask('TK-2', 'w1', 'b')).rejects.toThrow('由 task-manager 派单')
    await board.updateTask('TK-2', 'tm', { worker: 'w2' })
    await expect(board.claimTask('TK-2', 'w1', 'b')).rejects.toThrow('指定由 w2')
    await board.updateTask('TK-2', 'tm', { worker: 'w1' })
    expect((await board.claimTask('TK-2', 'w1', 'task/TK-2-b')).status).toBe('in_progress')
  })

  it('依赖被取消：任务阻塞，即使已指派也不能认领', async () => {
    await mkDep('A')
    await mkDep('B', ['TK-1'], 'w1')
    await board.updateTask('TK-1', 'pm', { status: 'cancelled' })
    await expect(board.claimTask('TK-2', 'w1', 'b')).rejects.toThrow('已取消')
  })

  it('没有依赖的任务认领行为不变', async () => {
    await mkDep('A')
    expect((await board.claimTask('TK-1', 'anyone', 'task/TK-1-a')).status).toBe('in_progress')
  })
})

describe('修改问题陈述 editQuestion（TK-131）', () => {
  const mkD = (body = '原问题第一行\n原问题第二行'): Promise<{ id: string }> => board.createDiscussion({ title: '议题', body, needsUser: false, createdBy: 'architect' })

  it('只替换问题陈述，讨论记录区一字不改；同次写入追加说明留言（作者是调用者）；版本号 +1', async () => {
    await mkD()
    await board.replyDiscussion('D-1', 'worker-1', '我的意见 A')
    const before = (await board.getDiscussion('D-1')).body
    const logBefore = before.slice(before.indexOf('## 讨论记录'))
    const d = await board.editQuestion('D-1', 'worker-1', '新问题', '第二个问题已不存在（见 TK-9）')
    expect(d.questionVersion).toBe(2)
    const after = (await board.getDiscussion('D-1')).body
    expect(after.startsWith('新问题\n\n## 讨论记录')).toBe(true)
    expect(after).toContain(logBefore.trimEnd()) // 原有留言原文保留
    expect(after).toContain('· worker-1\n\n已修改问题陈述（v2）：第二个问题已不存在（见 TK-9）')
    expect(after).not.toContain('原问题第一行')
    const again = await board.editQuestion('D-1', 'architect', '更新后的问题', '再改一次')
    expect(again.questionVersion).toBe(3)
    expect((await board.getDiscussion('D-1')).body).toContain('已修改问题陈述（v3）：再改一次')
  })

  it('reason 为空 / 问题为空 / 内容没变 / 已定论 / 不存在的讨论：拒绝，且不改任何东西', async () => {
    await mkD()
    const orig = (await board.getDiscussion('D-1')).body
    await expect(board.editQuestion('D-1', 'w', '新', '  ')).rejects.toThrow('reason')
    await expect(board.editQuestion('D-1', 'w', '   ', '原因')).rejects.toThrow('不能为空')
    await expect(board.editQuestion('D-1', 'w', '原问题第一行\n原问题第二行', '原因')).rejects.toThrow('相同')
    await expect(board.editQuestion('D-9', 'w', '新', '原因')).rejects.toThrow('不存在')
    await board.setDiscussionStatus('D-1', 'architect', 'settled')
    await expect(board.editQuestion('D-1', 'w', '新', '原因')).rejects.toThrow('已定论')
    const now = await board.getDiscussion('D-1')
    expect(now.body).toBe(orig)
    expect(now.questionVersion).toBeUndefined()
    expect(await board.questionHistory('D-1')).toEqual([])
  })

  it('历史版本：保存被替换的旧版本全文、作者、时间、reason；按版本号升序；没改过为空', async () => {
    await mkD('v1 的问题陈述')
    expect(await board.questionHistory('D-1')).toEqual([])
    await board.editQuestion('D-1', 'worker-1', 'v2 的问题陈述', '原因一')
    await board.editQuestion('D-1', 'worker-2', 'v3 的问题陈述', '原因二')
    const h = await board.questionHistory('D-1')
    expect(h.map((v) => [v.version, v.editedBy, v.reason, v.question])).toEqual([
      [1, 'worker-1', '原因一', 'v1 的问题陈述'],
      [2, 'worker-2', '原因二', 'v2 的问题陈述']
    ])
    expect(Number.isNaN(Date.parse(h[0].editedAt))).toBe(false)
    // history 目录不会被当成讨论
    expect((await board.listDiscussions()).map((d) => d.id)).toEqual(['D-1'])
    await expect(board.questionHistory('D-7')).rejects.toThrow('不存在')
  })

  it('没有任何接口能改已有留言：replyDiscussion 只追加；BoardStore 不暴露整体改写 body 的公开方法', async () => {
    await mkD()
    await board.replyDiscussion('D-1', 'user', '留言一')
    await board.replyDiscussion('D-1', 'w', '留言二')
    const body = (await board.getDiscussion('D-1')).body
    expect(body.indexOf('留言一')).toBeLessThan(body.indexOf('留言二'))
    // 没有"整体改写 body / 改某条留言"的入口：修改只能走 editQuestion（只动问题陈述）
    const names = Object.getOwnPropertyNames(BoardStore.prototype)
    expect(names.filter((n) => /^(update|rewrite|replace|edit|set)(Discussion(Body)?|Entry|Reply|Comment)$/.test(n) && n !== 'setDiscussionStatus' && n !== 'setDiscussionPinned')).toEqual([])
    expect(names).toContain('editQuestion')
  })
})

describe('任务挂起 blocked（TK-159）', () => {
  const mkB = (title: string, dependsOn?: string[], worker?: string): Promise<{ id: string; status: string }> =>
    board.createTask({ title, body: 'b', priority: 'P1', createdBy: 'pm', ...(dependsOn ? { dependsOn } : {}), ...(worker ? { worker } : {}) })
  const status = async (id: string): Promise<string> => (await board.getTask(id)).status

  it('建带未完成依赖的任务 → 自动挂起并记进展；依赖合并后自动解除回 todo，指定执行者不变', async () => {
    await mkB('A')
    const b = await mkB('B', ['TK-1'], 'w1')
    expect(b.status).toBe('blocked')
    expect((await board.getTask('TK-2')).body).toContain('自动挂起：依赖 TK-1 尚未完成')
    await board.claimTask('TK-1', 'w9', 'task/TK-1-a')
    await board.updateTask('TK-1', 'w9', { status: 'review' })
    await board.updateTask('TK-1', 'rv', { status: 'merged' })
    const t = await board.getTask('TK-2')
    expect(t.status).toBe('todo')
    expect(t.worker).toBe('w1')
    expect(t.body).toContain('挂起解除：TK-1 已合并')
  })

  it('挂起关联讨论：定论后自动解除；未定论不解除', async () => {
    await board.createDiscussion({ title: '议题', body: 'q', needsUser: true, createdBy: 'architect' })
    await mkB('A')
    await board.updateTask('TK-1', 'architect', { status: 'blocked', waitFor: { discussions: ['D-1'], reason: '等用户拍板' } })
    expect(await status('TK-1')).toBe('blocked')
    await board.replyDiscussion('D-1', 'user', '选 A', 'answered')
    expect(await status('TK-1')).toBe('blocked')
    await board.setDiscussionStatus('D-1', 'architect', 'settled')
    expect(await status('TK-1')).toBe('todo')
    expect((await board.getTask('TK-1')).blockedOn).toBeUndefined()
  })

  it('只有 reason：不自动解除；必须说明等什么；讨论必须存在；人工 todo 解除不需要原因', async () => {
    await mkB('A')
    await expect(board.updateTask('TK-1', 'pm', { status: 'blocked' })).rejects.toThrow('必须说明等什么')
    await expect(board.updateTask('TK-1', 'pm', { status: 'blocked', waitFor: { discussions: ['D-9'] } })).rejects.toThrow('不存在')
    await board.updateTask('TK-1', 'pm', { status: 'blocked', waitFor: { reason: '等外部结论' } })
    await board.reconcileBlocked()
    expect(await status('TK-1')).toBe('blocked')
    await board.updateTask('TK-1', 'pm', { status: 'todo' })
    expect(await status('TK-1')).toBe('todo')
    expect((await board.getTask('TK-1')).blockedOn).toBeUndefined()
  })

  it('进行中的任务挂起：清空负责人、保留分支与指定执行者；解除后回 todo，仍可由原执行者沿用原分支认领', async () => {
    await mkB('A', undefined, 'w1')
    await board.claimTask('TK-1', 'w1', 'task/TK-1-a')
    const t = await board.updateTask('TK-1', 'w1', { status: 'blocked', waitFor: { reason: '等用户拍板登录方案' } })
    expect(t.status).toBe('blocked')
    expect(t.assignee).toBeUndefined()
    expect(t.branch).toBe('task/TK-1-a')
    expect(t.worker).toBe('w1')
    await board.updateTask('TK-1', 'pm', { status: 'todo' })
    const c = await board.claimTask('TK-1', 'w1', 'task/other')
    expect(c.branch).toBe('task/TK-1-a')
  })

  it('claim 拒绝 blocked 任务；依赖被取消时不解除', async () => {
    await mkB('A')
    await board.updateTask('TK-1', 'pm', { status: 'blocked', waitFor: { reason: '等人' } })
    await expect(board.claimTask('TK-1', 'w1', 'b')).rejects.toThrow('处于挂起')
    await mkB('B')
    await mkB('C', ['TK-2'])
    expect(await status('TK-3')).toBe('blocked')
    await board.updateTask('TK-2', 'pm', { status: 'cancelled' })
    expect(await status('TK-3')).toBe('blocked')
    await expect(board.claimTask('TK-3', 'w1', 'b')).rejects.toThrow('已取消')
  })

  it('旧数据迁移：磁盘上"todo 且依赖未满足"的任务，对账后转为 blocked 并记进展', async () => {
    await mkB('A')
    const raw = await mkB('B')
    const file = (await readdir(join(dir, 'tasks'))).find((f) => f.startsWith(`${raw.id}-`)) ?? ''
    const text = await readFile(join(dir, 'tasks', file), 'utf8')
    await writeFile(join(dir, 'tasks', file), text.replace('status: todo', 'status: todo\ndependsOn:\n  - TK-1'))
    expect(await status('TK-2')).toBe('todo')
    expect(await board.reconcileBlocked()).toEqual(['TK-2'])
    expect(await status('TK-2')).toBe('blocked')
    expect(await board.reconcileBlocked()).toEqual([]) // 幂等
  })

  it('状态迁移表：todo / in_progress / rejected → blocked；blocked → todo / cancelled，不能直接认领或完成', () => {
    for (const from of ['todo', 'in_progress', 'rejected'] as const) expect(ALLOWED_TRANSITIONS[from]).toContain('blocked')
    expect(ALLOWED_TRANSITIONS.blocked).toEqual(['todo', 'cancelled'])
  })
})

describe('路线图阶段 phase（TK-182）', () => {
  const mkP = (title: string, o: { status?: 'planned' | 'active'; order?: number } = {}): ReturnType<BoardStore['createPhase']> => board.createPhase({ title, goal: '目标', actor: 'architect', ...o })
  const mkT = (title: string, phase?: string, priority: 'P0' | 'P1' | 'P2' = 'P1'): Promise<{ id: string }> =>
    board.createTask({ title, body: 'b', priority, createdBy: 'pm', ...(phase ? { phase } : {}) })

  it('创建阶段：编号递增、默认 planned、order 默认排最后，落盘到 phases/ 且可重读', async () => {
    const a = await mkP('阶段一')
    const b = await mkP('阶段二')
    expect([a.id, b.id]).toEqual(['P-1', 'P-2'])
    expect(a.status).toBe('planned')
    expect(b.order).toBeGreaterThan(a.order)
    expect((await readdir(join(dir, 'phases'))).length).toBe(2)
    const back = await board.getPhase('P-1')
    expect(back.title).toBe('阶段一')
    expect(back.goal).toBe('目标')
    expect((await board.listPhases()).map((p) => p.id)).toEqual(['P-1', 'P-2'])
  })

  it('同一时间只能有一个 active：创建或切换第二个 active 被拒绝并提示先完成；完成后可开始下一个', async () => {
    await mkP('一', { status: 'active' })
    await expect(mkP('二', { status: 'active' })).rejects.toThrow('请先把它完成')
    await mkP('二')
    await expect(board.updatePhase('P-2', 'architect', { status: 'active' })).rejects.toThrow('已有进行中的阶段 P-1')
    const done = await board.updatePhase('P-1', 'architect', { status: 'done', summary: '总结' })
    expect(done.doneAt).toBeDefined()
    expect(done.summary).toBe('总结')
    const next = await board.updatePhase('P-2', 'architect', { status: 'active' })
    expect(next.startedAt).toBeDefined()
  })

  it('任务带阶段：必须是存在的阶段；task_update 可改 / 清除（空字符串）并写进展', async () => {
    await mkP('一')
    await expect(mkT('坏', 'P-9')).rejects.toThrow()
    const t = await mkT('任务', 'P-1')
    expect((await board.getTask(t.id)).phase).toBe('P-1')
    await board.updateTask(t.id, 'architect', { phase: '' })
    const cleared = await board.getTask(t.id)
    expect(cleared.phase).toBeUndefined()
    expect(cleared.body).toContain('阶段')
  })

  it('planned 阶段的任务不可认领（P0 例外）；阶段开始后可认领；无阶段任务不受影响', async () => {
    await mkP('未来')
    const p1 = await mkT('普通', 'P-1')
    const p0 = await mkT('紧急', 'P-1', 'P0')
    const free = await mkT('随时')
    await expect(board.claimTask(p1.id, 'w1', 'task/a')).rejects.toThrow('属于未来阶段')
    await board.claimTask(p0.id, 'w1', 'task/b')
    await board.claimTask(free.id, 'w1', 'task/c')
    await board.updatePhase('P-1', 'architect', { status: 'active' })
    await board.claimTask(p1.id, 'w2', 'task/a')
    expect((await board.getTask(p1.id)).status).toBe('in_progress')
  })

  it('任务在 active 阶段期间合并 / 完成 → 记录 doneDuringPhase（计划外任务也记）；之后再变更不覆盖', async () => {
    await mkP('一', { status: 'active' })
    const planned = await mkT('计划内', 'P-1')
    const extra = await mkT('计划外')
    for (const id of [planned.id, extra.id]) {
      await board.claimTask(id, 'w1', `task/${id}`)
      await board.updateTask(id, 'w1', { status: 'review' })
      await board.updateTask(id, 'rv', { status: 'merged' })
    }
    expect((await board.getTask(planned.id)).doneDuringPhase).toBe('P-1')
    expect((await board.getTask(extra.id)).doneDuringPhase).toBe('P-1')
    await board.updatePhase('P-1', 'architect', { status: 'done' })
    await board.updateTask(planned.id, 'tm', { status: 'released' })
    expect((await board.getTask(planned.id)).doneDuringPhase).toBe('P-1')
  })

  it('没有 active 阶段时完成任务不记 doneDuringPhase；无阶段项目的任务行为与之前一致', async () => {
    const t = await mkT('普通')
    await board.claimTask(t.id, 'w1', 'task/x')
    await board.updateTask(t.id, 'w1', { status: 'review' })
    await board.updateTask(t.id, 'rv', { status: 'merged' })
    const got = await board.getTask(t.id)
    expect(got.doneDuringPhase).toBeUndefined()
    expect(got.phase).toBeUndefined()
    expect(await board.listPhases()).toEqual([])
  })

  it('completionNotifiedAt 可写入 / 清除；重新开始阶段时重置', async () => {
    await mkP('一', { status: 'active' })
    const n = await board.updatePhase('P-1', 'app', { completionNotifiedAt: '2026-01-01T00:00:00.000Z' })
    expect(n.completionNotifiedAt).toBeDefined()
    await board.updatePhase('P-1', 'app', { status: 'planned' })
    await board.updatePhase('P-1', 'app', { status: 'active' })
    expect((await board.getPhase('P-1')).completionNotifiedAt).toBeUndefined()
  })

  it('修改阶段：标题 / 目标 / 目标日期（空串清除）写 phase_updated 事件', async () => {
    await mkP('一')
    await board.updatePhase('P-1', 'architect', { title: '新标题', targetDate: '2026-12-31' })
    expect((await board.getPhase('P-1')).targetDate).toBe('2026-12-31')
    await board.updatePhase('P-1', 'architect', { targetDate: '' })
    expect((await board.getPhase('P-1')).targetDate).toBeUndefined()
    const evs = await events.list()
    expect(evs.filter((e) => e.kind === 'phase_updated').length).toBeGreaterThanOrEqual(3)
  })
})
