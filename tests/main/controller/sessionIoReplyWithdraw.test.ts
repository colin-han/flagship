import { describe, expect, it } from 'vitest'
import { SessionIoService, type SessionIoServiceHost } from '../../../src/main/controller/sessionIo'

/** 从主入口回复直改的审查话题：撤回「合入」失败时回复照常保存并通知订阅者，同时告诉用户「合入」可能仍有效（TK-649）。 */

interface Watchdog {
  slug: string
  session: string
  label: string
  detail: string
  level?: string
}

const rig = (withdraw: () => Promise<void>) => {
  const watchdogs: Watchdog[] = []
  const notified: Array<{ id: string; seq: number; body: string }> = []
  const discussion = { id: 'D-7', review: { kind: 'direct' } }
  const ctx = {
    cfg: { slug: 'demo' },
    board: {
      replyDiscussion: async (_id: string, _user: string, _body: string, _status: unknown, opts: { onSaved?: (n: number) => void }) => {
        opts.onSaved?.(3)
        return discussion
      }
    },
    reviews: { withdraw: async () => withdraw() }
  }
  const host = {
    requireBound: () => ctx,
    notifyDiscussionReplied: (_ctx: unknown, d: { id: string }, body: string, seq: number) => void notified.push({ id: d.id, seq, body }),
    reportWatchdog: (r: Watchdog) => void watchdogs.push(r)
  } as unknown as SessionIoServiceHost
  const svc = new SessionIoService(host)
  return { svc, watchdogs, notified }
}

describe('从主入口回复审查话题（TK-649）', () => {
  it('撤回失败：回复照常保存并通知订阅者，并发出一条告警', async () => {
    const { svc, watchdogs, notified } = rig(async () => {
      throw new Error('磁盘不可写')
    })
    await expect(svc.replyDiscussion(1, 'D-7', '这里要改')).resolves.toBeUndefined()
    expect(notified).toEqual([{ id: 'D-7', seq: 3, body: '这里要改' }])
    expect(watchdogs).toHaveLength(1)
    expect(watchdogs[0]).toMatchObject({ slug: 'demo', session: 'demo-architect', label: '直改的合入没有撤回', level: 'error' })
    expect(watchdogs[0]?.detail).toContain('D-7')
    expect(watchdogs[0]?.detail).toContain('磁盘不可写')
  })

  it('撤回成功：没有告警，回复照常通知', async () => {
    const { svc, watchdogs, notified } = rig(async () => undefined)
    await svc.replyDiscussion(1, 'D-7', '这里要改')
    expect(watchdogs).toHaveLength(0)
    expect(notified).toHaveLength(1)
  })
})
