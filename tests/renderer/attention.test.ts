import { describe, expect, it } from 'vitest'
import type { Discussion, SessionRuntime, Task } from '@shared/types'
import { DISCUSSION_STATUS_LABEL } from '../../src/renderer/components/labels'
import {
  countAbnormalSessions,
  formatStall,
  isAttention,
  isRejectionAlert,
  isStalled,
  sortDiscussions,
  sortTasks,
  STALL_ACTIVE_MS,
  STALL_REVIEW_MS,
  stallHint
} from '../../src/renderer/attention'

const disc = (id: string, status: Discussion['status'], updatedAt: string): Discussion => ({
  id,
  title: id,
  status,
  createdBy: 'x',
  subscribers: [],
  linkedDocs: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt,
  body: ''
})
const task = (id: string, status: Task['status'], priority: Task['priority'] = 'P1', createdAt = '2026-01-01T00:00:00Z'): Task => ({
  id,
  title: id,
  status,
  priority,
  createdBy: 'x',
  createdAt,
  updatedAt: createdAt,
  body: ''
})

describe('sortDiscussions', () => {
  it('puts needs-user first, then discussing, settled last; newest first within a group', () => {
    const out = sortDiscussions([
      disc('D-1', 'settled', '2026-01-05T00:00:00Z'),
      disc('D-2', 'discussing', '2026-01-02T00:00:00Z'),
      disc('D-3', 'needs-user', '2026-01-01T00:00:00Z'),
      disc('D-4', 'needs-user', '2026-01-03T00:00:00Z'),
      disc('D-5', 'discussing', '2026-01-04T00:00:00Z')
    ])
    expect(out.map((d) => d.id)).toEqual(['D-4', 'D-3', 'D-5', 'D-2', 'D-1'])
  })

  it('等待回答 > 已回答 > 讨论中 > 已定论', () => {
    const out = sortDiscussions([
      disc('D-1', 'settled', '2026-01-05T00:00:00Z'),
      disc('D-2', 'discussing', '2026-01-05T00:00:00Z'),
      disc('D-3', 'answered', '2026-01-01T00:00:00Z'),
      disc('D-4', 'needs-user', '2026-01-01T00:00:00Z')
    ])
    expect(out.map((d) => d.id)).toEqual(['D-4', 'D-3', 'D-2', 'D-1'])
  })

  it('已回答不算需要用户关注；文案', () => {
    expect(isAttention(disc('D-1', 'answered', '2026-01-01T00:00:00Z'))).toBe(false)
    expect(isAttention(disc('D-2', 'needs-user', '2026-01-01T00:00:00Z'))).toBe(true)
    expect(DISCUSSION_STATUS_LABEL).toEqual({ 'needs-user': '等待回答', answered: '已回答', discussing: '讨论中', settled: '已定论' })
  })

  it('does not mutate the input', () => {
    const input = [disc('D-1', 'settled', '2026-01-01T00:00:00Z'), disc('D-2', 'needs-user', '2026-01-01T00:00:00Z')]
    sortDiscussions(input)
    expect(input.map((d) => d.id)).toEqual(['D-1', 'D-2'])
  })
})

describe('sortTasks', () => {
  it('puts rejected and review first and done last', () => {
    const out = sortTasks([
      task('TK-1', 'merged'),
      task('TK-2', 'todo', 'P0'),
      task('TK-3', 'review'),
      task('TK-4', 'in_progress'),
      task('TK-5', 'cancelled'),
      task('TK-6', 'rejected'),
      task('TK-7', 'claimed')
    ])
    expect(out.map((t) => t.id)).toEqual(['TK-3', 'TK-6', 'TK-4', 'TK-7', 'TK-2', 'TK-1', 'TK-5'])
  })

  it('orders by priority then creation time within a status', () => {
    const out = sortTasks([
      task('TK-1', 'todo', 'P2', '2026-01-01T00:00:00Z'),
      task('TK-2', 'todo', 'P0', '2026-01-03T00:00:00Z'),
      task('TK-3', 'todo', 'P0', '2026-01-02T00:00:00Z')
    ])
    expect(out.map((t) => t.id)).toEqual(['TK-3', 'TK-2', 'TK-1'])
  })
})

describe('isAttention', () => {
  it('flags needs-user discussions and review tasks; a plain rejection is routine, not attention (TK-59)', () => {
    expect(isAttention(disc('D-1', 'needs-user', ''))).toBe(true)
    expect(isAttention(disc('D-1', 'discussing', ''))).toBe(false)
    expect(isAttention(task('TK-1', 'rejected'))).toBe(false)
    expect(isAttention(task('TK-1', 'review'))).toBe(true)
    expect(isAttention(task('TK-1', 'in_progress'))).toBe(false)
  })
})

const NOW = Date.parse('2026-02-01T12:00:00Z')
const ago = (ms: number): string => new Date(NOW - ms).toISOString()
const MIN = 60_000
const taskAt = (id: string, status: Task['status'], ageMs: number, priority: Task['priority'] = 'P1'): Task => ({
  ...task(id, status, priority),
  updatedAt: ago(ageMs)
})

describe('isStalled', () => {
  it('review 超过 30 分钟未更新视为停滞，恰好 30 分钟不算', () => {
    expect(isStalled(taskAt('TK-1', 'review', STALL_REVIEW_MS), NOW)).toBe(false)
    expect(isStalled(taskAt('TK-1', 'review', STALL_REVIEW_MS + MIN), NOW)).toBe(true)
    expect(isStalled(taskAt('TK-1', 'review', 10 * MIN), NOW)).toBe(false)
  })

  it('claimed / in_progress / rejected 超过 2 小时未更新视为停滞', () => {
    for (const status of ['claimed', 'in_progress', 'rejected'] as const) {
      expect(isStalled(taskAt('TK-1', status, STALL_ACTIVE_MS), NOW)).toBe(false)
      expect(isStalled(taskAt('TK-1', status, STALL_ACTIVE_MS + MIN), NOW)).toBe(true)
      // 45 分钟对这些状态不算停滞
      expect(isStalled(taskAt('TK-1', status, 45 * MIN), NOW)).toBe(false)
    }
  })

  it('todo / merged / cancelled 不会停滞；updatedAt 无法解析时不算停滞', () => {
    for (const status of ['todo', 'merged', 'done', 'cancelled'] as const) {
      expect(isStalled(taskAt('TK-1', status, 99 * 60 * MIN), NOW)).toBe(false)
    }
    expect(isStalled({ ...taskAt('TK-1', 'review', 0), updatedAt: 'garbage' }, NOW)).toBe(false)
  })
})

describe('停滞任务的关注与排序', () => {
  it('停滞的进行中任务计入关注项；不传 now 时保持原行为', () => {
    const t = taskAt('TK-1', 'in_progress', 3 * 60 * MIN)
    expect(isAttention(t, NOW)).toBe(true)
    expect(isAttention(t)).toBe(false)
    expect(isAttention(taskAt('TK-2', 'in_progress', 10 * MIN), NOW)).toBe(false)
    expect(isAttention(taskAt('TK-3', 'review', 1 * MIN), NOW)).toBe(true)
  })

  it('同组内停滞任务置顶，其次按优先级；不跨组', () => {
    const out = sortTasks(
      [
        taskAt('TK-1', 'in_progress', 10 * MIN, 'P0'),
        taskAt('TK-2', 'in_progress', 3 * 60 * MIN, 'P2'),
        taskAt('TK-3', 'in_progress', 3 * 60 * MIN, 'P1'),
        taskAt('TK-4', 'review', 1 * MIN),
        taskAt('TK-5', 'claimed', 5 * 60 * MIN)
      ],
      NOW
    )
    expect(out.map((t) => t.id)).toEqual(['TK-4', 'TK-3', 'TK-2', 'TK-1', 'TK-5'])
  })

  it('不传 now 时排序与之前一致', () => {
    const out = sortTasks([taskAt('TK-1', 'in_progress', 10 * MIN, 'P2'), taskAt('TK-2', 'in_progress', 5 * 60 * MIN, 'P0')])
    expect(out.map((t) => t.id)).toEqual(['TK-2', 'TK-1'])
  })
})

describe('formatStall / stallHint', () => {
  it('不足 1 小时按分钟，否则按小时', () => {
    expect(formatStall(40 * MIN)).toBe('40m')
    expect(formatStall(59 * MIN + 59_000)).toBe('59m')
    expect(formatStall(2 * 60 * MIN + 30 * MIN)).toBe('2h')
  })

  it('review 提示 reviewer 可能未收到请求', () => {
    expect(stallHint(taskAt('TK-1', 'review', 40 * MIN), 40 * MIN)).toBe('待审查已 40 分钟无进展，reviewer 可能未收到合并请求')
    expect(stallHint(taskAt('TK-1', 'in_progress', 3 * 60 * MIN), 3 * 60 * MIN)).toContain('3 小时无进展')
  })
})

describe('countAbnormalSessions', () => {
  const s = (status: SessionRuntime['status'], envOk?: boolean): SessionRuntime => ({ name: status, role: 'r', model: 'm', cwd: '', status, envOk })
  it('巡检发现异常（alert）的会话也计入异常', () => {
    expect(countAbnormalSessions([{ ...s('busy'), alert: '可能卡住：…' }, s('idle')])).toBe(1)
  })

  it('failed / offline / envOk===false 计入异常，其余不计', () => {
    expect(
      countAbnormalSessions([s('busy'), s('idle'), s('waiting'), s('starting'), s('failed'), s('offline'), s('idle', false), s('busy', true)])
    ).toBe(3)
    expect(countAbnormalSessions([])).toBe(0)
  })
})

describe('isRejectionAlert（TK-59：打回的例外）', () => {
  const NOW2 = Date.parse('2026-02-01T12:00:00Z')
  const rej = (status: Task['status'], ageMin: number, count?: number): Task => ({
    ...task('TK-1', status),
    updatedAt: new Date(NOW2 - ageMin * 60_000).toISOString(),
    ...(count === undefined ? {} : { rejectionCount: count })
  })

  it('普通打回（刚打回、连续次数少）不提示', () => {
    expect(isRejectionAlert(rej('rejected', 1), NOW2)).toBe(false)
    expect(isRejectionAlert(rej('rejected', 29, 2), NOW2)).toBe(false)
    expect(isAttention(rej('rejected', 5, 1), NOW2)).toBe(false)
  })

  it('打回后超过 30 分钟无人处理才提示（负责人开始处理 = 状态变 in_progress 后不再提示）', () => {
    expect(isRejectionAlert(rej('rejected', 29.9), NOW2)).toBe(false)
    expect(isRejectionAlert(rej('rejected', 30), NOW2)).toBe(true)
    expect(isAttention(rej('rejected', 31), NOW2)).toBe(true)
    expect(isRejectionAlert(rej('in_progress', 45, 1), NOW2)).toBe(false)
  })

  it('同一任务连续被打回 3 次及以上才提示（被打回或正在处理时）', () => {
    expect(isRejectionAlert(rej('rejected', 1, 3), NOW2)).toBe(true)
    expect(isRejectionAlert(rej('in_progress', 1, 4), NOW2)).toBe(true)
    expect(isRejectionAlert(rej('merged', 1, 5), NOW2)).toBe(false)
    expect(isRejectionAlert(rej('review', 1, 5), NOW2)).toBe(false)
  })

  it('updatedAt 无法解析时不算', () => {
    expect(isRejectionAlert({ ...task('TK-1', 'rejected'), updatedAt: 'garbage' }, NOW2)).toBe(false)
  })
})
