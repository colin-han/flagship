import { describe, expect, it } from 'vitest'
import type { TaskComment, TaskStatus } from '../../../src/shared/types'
import { claimCommentHint, deliveredTo, DELIVERY_PENDING, unassignedCommentMessage } from '../../../src/shared/comments'
import { ReleaseGitService, type ReleaseGitServiceHost } from '../../../src/main/controller/releaseGit'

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
    injectorFor: (_c: unknown, to: string) => ({ enqueueOnce: (key: string, text: string) => void injected.push({ to, key, text }) })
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
