import { describe, expect, it } from 'vitest'
import type { TaskComment, TaskStatus } from '../../../src/shared/types'
import { claimCommentHint, deliveredTo, DELIVERY_PENDING, unassignedCommentMessage } from '../../../src/shared/comments'
import { ReleaseGitService, type ReleaseGitServiceHost } from '../../../src/main/controller/releaseGit'
import { SessionInjector } from '../../../src/main/project/taskReview'
import type { MessageKind } from '../../../src/main/project/delivery'

interface FakeTask {
  status: TaskStatus
  assignee?: string
}

/** 假看板 + 假注入器：只记录 addComment 的 delivery 与注入内容。 */
function harness(task: FakeTask, sessionNames: Record<string, string>): { svc: ReleaseGitService; deliveries: (string | undefined)[]; injected: { to: string; key: string; text: string }[] } {
  const deliveries: (string | undefined)[] = []
  const injected: { to: string; key: string; text: string }[] = []
  const ctx = {
    sessionNames,
    board: {
      getTask: () => Promise.resolve(task),
      addComment: (_id: string, _author: string, _body: string, o: { delivery?: string }) => {
        deliveries.push(o.delivery)
        return Promise.resolve({ comment: { n: 1, body: 'hi', author: 'user', at: 't', delivery: o.delivery }, seq: 42 })
      }
    }
  }
  const host = {
    requireBound: () => ctx,
    deliver: (_c: unknown, to: string, key: string, text: string) => void injected.push({ to, key, text })
  } as unknown as ReleaseGitServiceHost
  return { svc: new ReleaseGitService(host), deliveries, injected }
}

const names = { architect: 'demo-architect', 'worker-1': 'demo-worker-1' }

describe('任务留言路由（TK-508）', () => {
  it.each<FakeTask>([{ status: 'todo' }, { status: 'blocked', assignee: 'demo-worker-1' }, { status: 'todo', assignee: 'demo-worker-1' }, { status: 'in_progress' }, { status: 'rejected' }])(
    '没有负责人在做的任务（%o）：留言立即注入 architect，delivery 记为 architect',
    async (task) => {
      const h = harness(task, names)
      await h.svc.addTaskComment(1 as never, 'TK-1', 'hi')
      expect(h.deliveries).toEqual([deliveredTo('demo-architect')])
      expect(h.injected).toHaveLength(1)
      expect(h.injected[0]).toMatchObject({ to: 'demo-architect', key: 'input:42' })
      expect(h.injected[0].text).toMatch(/^\[input #42\]\n\[flagship-event\]/)
      expect(h.injected[0].text).toContain('未分配任务 TK-1')
      expect(h.injected[0].text).toContain('replyTo=1')
    }
  )

  it.each<TaskStatus>(['in_progress', 'rejected'])('%s 且有负责人：仍注入给负责人', async (status) => {
    const h = harness({ status, assignee: 'demo-worker-1' }, names)
    await h.svc.addTaskComment(1 as never, 'TK-1', 'hi')
    expect(h.deliveries).toEqual([deliveredTo('demo-worker-1')])
    expect(h.injected[0]).toMatchObject({ to: 'demo-worker-1' })
    expect(h.injected[0].text).not.toContain('未分配任务')
  })

  it('项目里没有 architect 会话：退回「待认领后送达」，不注入', async () => {
    const h = harness({ status: 'todo' }, { 'worker-1': 'demo-worker-1' })
    await h.svc.addTaskComment(1 as never, 'TK-1', 'hi')
    expect(h.deliveries).toEqual([DELIVERY_PENDING])
    expect(h.injected).toEqual([])
  })
})

describe('认领提示（TK-508）', () => {
  const c = (n: number, delivery: string): TaskComment => ({ n, author: 'user', at: 't', body: `q${n}`, delivery })

  it('已送达 architect 的未处理留言不再提示；待认领后送达的仍提示', () => {
    const arch = new Set([deliveredTo('demo-architect')])
    expect(claimCommentHint('TK-1', [c(1, deliveredTo('demo-architect'))], arch)).toBe('')
    expect(claimCommentHint('TK-1', [c(1, deliveredTo('demo-architect')), c(2, DELIVERY_PENDING)], arch)).toContain('1 条未处理')
    expect(claimCommentHint('TK-1', [c(1, deliveredTo('demo-architect'))])).toContain('1 条未处理')
  })

  it('unassignedCommentMessage 带任务号、状态与回复方式', () => {
    const text = unassignedCommentMessage('TK-9', 'todo', { n: 3, body: '请先做 A' })
    expect(text).toContain('TK-9')
    expect(text).toContain('请先做 A')
    expect(text).toContain('replyTo=3')
  })
})

/**
 * 用户在任务上留言，负责人正忙（TK-724）：留言是用户的话，要像讨论回复一样忙碌时也立即写出，并落盘（app 重启不丢）。
 * 这里用真实的 SessionInjector，看的是实际写出与落盘。
 */
describe('任务留言的投递（TK-724）', () => {
  /** 每个会话一个真实的注入器；写出、落盘、送达都记下来 */
  function liveHarness(task: FakeTask, status: 'busy' | 'idle', writeFails = false) {
    const writes: { session: string; text: string }[] = []
    const persisted = new Map<string, Map<string, { key: string; text: string; createdAt: number }>>()
    const added: string[] = []
    const injectors = new Map<string, SessionInjector>()
    const injectorFor = (_c: unknown, session: string): SessionInjector => {
      let inj = injectors.get(session)
      if (!inj) {
        const store = persisted.get(session) ?? new Map<string, { key: string; text: string; createdAt: number }>()
        persisted.set(session, store)
        inj = new SessionInjector({
          write: (s, text) => {
            if (writeFails) throw new Error('终端未就绪')
            writes.push({ session: s, text })
          },
          sessionName: session,
          getStatus: () => status,
          persist: {
            add: (e) => {
              added.push(e.key)
              store.set(e.key, { key: e.key, text: e.text, createdAt: e.createdAt })
            },
            remove: (k) => void store.delete(k)
          },
          now: () => 1000
        })
        injectors.set(session, inj)
      }
      return inj
    }
    const ctx = {
      sessionNames: names,
      board: {
        getTask: () => Promise.resolve(task),
        addComment: () => Promise.resolve({ comment: { n: 1, body: 'hi', author: 'user', at: 't', delivery: deliveredTo('demo-worker-1') }, seq: 42 })
      }
    }
    const deliver = (c: unknown, session: string, key: string, text: string, kind: MessageKind): void => void injectorFor(c, session).enqueueOnce(key, text, kind)
    const host = { requireBound: () => ctx, deliver } as unknown as ReleaseGitServiceHost
    return { svc: new ReleaseGitService(host), writes, persisted, added, injectors }
  }

  it('负责人忙碌时：留言立即写出，并落盘', async () => {
    const h = liveHarness({ status: 'in_progress', assignee: 'demo-worker-1' }, 'busy')
    await h.svc.addTaskComment(1 as never, 'TK-1', 'hi')
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0]).toMatchObject({ session: 'demo-worker-1' })
    expect(h.writes[0].text).toContain('[input #42]')
    expect(h.added).toEqual(['input:42']) // 入队时落盘
    expect([...(h.persisted.get('demo-worker-1')?.keys() ?? [])]).toEqual([]) // 送达后删除
  })

  it('负责人空闲时：照常写出，送达后删除落盘记录', async () => {
    const h = liveHarness({ status: 'in_progress', assignee: 'demo-worker-1' }, 'idle')
    await h.svc.addTaskComment(1 as never, 'TK-1', 'hi')
    expect(h.writes).toHaveLength(1)
    expect(h.added).toEqual(['input:42'])
    expect([...(h.persisted.get('demo-worker-1')?.keys() ?? [])]).toEqual([])
  })

  it('重启后补发：落盘但未送达的留言放回队列只送达一次；已送达的不再补发', async () => {
    const h = liveHarness({ status: 'in_progress', assignee: 'demo-worker-1' }, 'busy', true)
    await h.svc.addTaskComment(1 as never, 'TK-1', 'hi')
    expect(h.writes).toEqual([]) // 写出失败，留在队列
    const store = h.persisted.get('demo-worker-1') ?? new Map()
    expect([...store.keys()]).toEqual(['input:42'])

    // 第一次重启：从落盘恢复，空闲后送达一次，并删除落盘记录
    const restart = (writes: string[], status: 'idle' | 'busy' = 'idle'): SessionInjector => {
      const inj = new SessionInjector({
        write: (_s, text) => void writes.push(text),
        sessionName: 'demo-worker-1',
        getStatus: () => status,
        persist: { add: () => undefined, remove: (k) => void store.delete(k) },
        now: () => 2000
      })
      for (const e of [...store.values()]) inj.restore(e)
      return inj
    }
    const first: string[] = []
    restart(first).flush()
    expect(first).toHaveLength(1)
    expect(first[0]).toContain('[input #42]')
    expect([...store.keys()]).toEqual([])

    // 第二次重启：已送达的不再补发
    const second: string[] = []
    restart(second).flush()
    expect(second).toEqual([])
  })
})
