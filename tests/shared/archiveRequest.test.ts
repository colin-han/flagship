import { describe, expect, it } from 'vitest'
import {
  activeRequestOf,
  archiveDiscussionTopic,
  archiveRequestMessage,
  canTransition,
  isActiveRequest,
  missingPlanMessage,
  planEstimates,
  recoverRequests,
  requestId,
  type ArchiveRequest
} from '../../src/shared/archiveRequest'
import type { ArchivePreview } from '../../src/shared/projectArchive'

const req = (over: Partial<ArchiveRequest> = {}): ArchiveRequest => ({ id: 'AR-1', slug: 'demo', status: 'discussing', createdAt: 't0', updatedAt: 't0', ...over })

const preview: ArchivePreview = {
  slug: 'demo',
  name: 'Demo',
  worktrees: [
    { role: 'worker-1', session: 'demo-worker-1', label: 'W-1', path: '/repo-worktrees/worker-1', exists: true, branch: 'task/TK-1', dirtyFiles: 2, bytes: 3000 },
    { role: 'worker-2', session: 'demo-worker-2', label: 'W-2', path: '/repo-worktrees/worker-2', exists: false, dirtyFiles: 0, bytes: 0 }
  ],
  dataBytes: 1000,
  estimatedArchiveBytes: 1000,
  estimatedFreedBytes: 3000,
  archivePath: '/data/archives/demo-x.tar.gz',
  freeBytes: 1_000_000
}

describe('归档请求：状态流转', () => {
  it('允许的迁移：沟通中 → 待确认 / 取消；待确认 → 归档中 / 回到沟通中 / 取消；归档中 → 完成 / 回到待确认；结束后不能再变', () => {
    expect(canTransition('discussing', 'confirming')).toBe(true)
    expect(canTransition('discussing', 'cancelled')).toBe(true)
    expect(canTransition('discussing', 'archiving')).toBe(false) // 没确认不能归档
    expect(canTransition('confirming', 'archiving')).toBe(true)
    expect(canTransition('confirming', 'discussing')).toBe(true)
    expect(canTransition('archiving', 'confirming')).toBe(true)
    expect(canTransition('archiving', 'done')).toBe(true)
    expect(canTransition('archiving', 'cancelled')).toBe(false) // 归档中不能取消
    expect(canTransition('done', 'discussing')).toBe(false)
    expect(canTransition('cancelled', 'discussing')).toBe(false)
  })

  it('进行中的请求：同一项目只认 discussing / confirming / archiving', () => {
    const list = [req({ id: 'AR-1', status: 'cancelled' }), req({ id: 'AR-2', status: 'confirming' }), req({ id: 'AR-3', slug: 'other' })]
    expect(activeRequestOf(list, 'demo')?.id).toBe('AR-2')
    expect(activeRequestOf(list, 'none')).toBeUndefined()
    expect(isActiveRequest({ status: 'done' })).toBe(false)
    expect(requestId(7)).toBe('AR-7')
  })

  it('重启恢复：归档中 → 项目已归档算完成，否则回到待确认并写明原因；其余不变', () => {
    const list = [req({ id: 'AR-1', slug: 'a', status: 'archiving' }), req({ id: 'AR-2', slug: 'b', status: 'archiving' }), req({ id: 'AR-3', slug: 'c', status: 'discussing' })]
    const out = recoverRequests(list, (slug) => slug === 'a', 't1')
    expect(out[0]).toMatchObject({ status: 'done', updatedAt: 't1' })
    expect(out[1]).toMatchObject({ status: 'confirming', updatedAt: 't1' })
    expect(out[1].lastError).toContain('没有完成')
    expect(out[2]).toBe(list[2])
  })
})

describe('归档请求：文案与估算', () => {
  it('讨论主题：预检结果、默认打包（数据目录 + 未提交改动）、默认清理（存在的 worktree）与可调整范围', () => {
    const t = archiveDiscussionTopic({ id: 'AR-1' }, preview)
    expect(t).toContain('AR-1')
    expect(t).toContain('archive_plan_set')
    expect(t).toContain('W-1 的未提交改动：2 个文件')
    expect(t).toContain('/repo-worktrees/worker-1')
    expect(t).not.toContain('/repo-worktrees/worker-2') // 不存在的 worktree 不列
    expect(t).toContain('绝不清理')
  })

  it('给 architect 的事件与缺清单提醒带请求号和讨论号', () => {
    expect(archiveRequestMessage({ id: 'AR-2', discussionId: 'D-9' }, 'Demo')).toMatch(/归档请求 AR-2[\s\S]*D-9[\s\S]*guide\(topic="archive"\)/)
    expect(missingPlanMessage({ id: 'AR-2', discussionId: 'D-9' })).toContain('archive_plan_set(requestId="AR-2"')
  })

  it('按清单估算：压缩包 = 数据目录 + 额外打包；释放 = worktree + 数据目录 + 清理项 − 压缩包', () => {
    expect(planEstimates(preview, [{ bytes: 500 }], [{ bytes: 200 }])).toEqual({ estimatedArchiveBytes: 1500, estimatedFreedBytes: 3000 + 1000 + 200 - 1500 })
    expect(planEstimates({ worktrees: [], dataBytes: 10 }, [{ bytes: 100 }], []).estimatedFreedBytes).toBe(0)
  })
})
