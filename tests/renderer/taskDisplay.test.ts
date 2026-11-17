import { describe, expect, it } from 'vitest'
import type { SessionStatus, Task } from '@shared/types'
import { TASK_STATUS_LABEL } from '../../src/renderer/components/labels'
import { displayStatus, statusLabel } from '../../src/renderer/taskDisplay'
import { stallHint } from '../../src/renderer/attention'
import { summarizeGroup } from '../../src/renderer/timelineGroups'

const sess = (name: string, status: SessionStatus): { name: string; status: SessionStatus } => ({ name, status })

describe('状态文案（TK-48）', () => {
  it('in_progress 显示"执行中"，claimed 显示"已认领（未开始）"', () => {
    expect(TASK_STATUS_LABEL.in_progress).toBe('执行中')
    expect(TASK_STATUS_LABEL.claimed).toBe('已认领（未开始）')
    expect(statusLabel('in_progress')).toBe('执行中')
  })
})

describe('displayStatus：历史 claimed 且负责人正在忙碌 → 显示为执行中（仅显示层）', () => {
  const task = (status: Task['status'], assignee?: string): Pick<Task, 'status' | 'assignee'> => ({ status, assignee })

  it('claimed + 负责人 busy → in_progress', () => {
    expect(displayStatus(task('claimed', 'p-worker-1'), [sess('p-worker-1', 'busy')])).toBe('in_progress')
  })

  it('claimed + 负责人不忙 / 离线 / 找不到 / 没有负责人 → 保持 claimed', () => {
    for (const s of ['idle', 'offline', 'waiting', 'starting', 'failed'] as const) {
      expect(displayStatus(task('claimed', 'p-worker-1'), [sess('p-worker-1', s)])).toBe('claimed')
    }
    expect(displayStatus(task('claimed', 'p-worker-1'), [sess('p-other', 'busy')])).toBe('claimed')
    expect(displayStatus(task('claimed'), [sess('p-worker-1', 'busy')])).toBe('claimed')
  })

  it('其他状态一律原样（不会把 todo / review 等改写）', () => {
    for (const s of ['todo', 'in_progress', 'review', 'rejected', 'merged', 'done', 'cancelled'] as const) {
      expect(displayStatus(task(s, 'p-worker-1'), [sess('p-worker-1', 'busy')])).toBe(s)
    }
  })
})

describe('各处文案保持一致', () => {
  const t = (status: Task['status']): Task => ({ id: 'TK-1', title: 't', status, priority: 'P1', createdBy: 'x', createdAt: '', updatedAt: '', body: '' })

  it('停滞提示用同一份中文状态文案', () => {
    expect(stallHint(t('in_progress'), 3 * 60 * 60_000)).toBe('执行中已 3 小时无进展，负责人可能卡住了')
    expect(stallHint(t('claimed'), 3 * 60 * 60_000)).toBe('已认领（未开始）已 3 小时无进展，负责人可能卡住了')
    expect(stallHint(t('review'), 40 * 60_000)).toContain('待审查已 40 分钟')
  })

  it('时间线分组摘要：新的认领事件直接是执行中；历史"认领任务"事件仍按已认领', () => {
    const ev = (seq: number, text: string): Parameters<typeof summarizeGroup>[0][number] => ({ seq, ts: '', actor: 'a', kind: 'task_updated', ref: 'TK-9', text })
    expect(summarizeGroup([ev(1, '认领任务 TK-9 并开始执行（状态 todo → in_progress，分支 task/x）')]).segments).toContain('任务 TK-9 → 执行中')
    expect(summarizeGroup([ev(1, '认领任务 TK-9（分支 task/x）')]).segments).toContain('任务 TK-9 → 已认领（未开始）')
    expect(summarizeGroup([ev(1, '更新任务 TK-9：状态 in_progress → review')]).segments).toContain('任务 TK-9 → 待审查')
  })
})

import { formatMergedAt, formatNotBefore, shortCommit, stageLabel } from '../../src/renderer/taskDisplay'
import { effectiveReleaseBranch, taskStage } from '../../src/shared/release'

describe('formatNotBefore（TK-104）', () => {
  const now = new Date(2026, 10, 17, 10, 0) // 2026-11-17 10:00 本地时间
  const at = (y: number, m: number, d: number, h: number, mi = 0): string => new Date(y, m - 1, d, h, mi).toISOString()

  it('今天 / 明天用相对说法', () => {
    expect(formatNotBefore(at(2026, 11, 17, 18), now)).toBe('今天 18:00')
    expect(formatNotBefore(at(2026, 11, 18, 9, 5), now)).toBe('明天 09:05')
  })

  it('今年其他日期：月-日 时:分；非今年：带年份（2099 年不再被误读成今年 1 月 1 日）', () => {
    expect(formatNotBefore(at(2026, 11, 25, 9), now)).toBe('11-25 09:00')
    expect(formatNotBefore(at(2099, 1, 1, 0), now)).toBe('2099-01-01 00:00')
    expect(formatNotBefore(at(2027, 1, 2, 8), now)).toBe('2027-01-02 08:00')
  })

  it('已过去的今天时间仍显示今天；非法 / 空返回空串', () => {
    expect(formatNotBefore(at(2026, 11, 17, 8), now)).toBe('今天 08:00')
    expect(formatNotBefore('nope', now)).toBe('')
    expect(formatNotBefore(undefined, now)).toBe('')
  })
})

describe('待发布显示规则（TK-67）', () => {
  it('stageLabel：设置发布分支时 merged=待发布，released/done 已完成；未设置时 merged 直接已完成', () => {
    expect(stageLabel('merged', true)).toBe('待发布')
    expect(stageLabel('merged', false)).toBe('已完成')
    expect(stageLabel('released', true)).toBe('已完成')
    expect(stageLabel('done', true)).toBe('已完成')
    expect(stageLabel('in_progress', true)).toBe('执行中')
  })
  it('taskStage 矩阵', () => {
    expect(taskStage({ status: 'merged' }, true)).toBe('pending')
    expect(taskStage({ status: 'merged' }, false)).toBe('done')
    expect(taskStage({ status: 'released' }, true)).toBe('done')
    expect(taskStage({ status: 'review' }, true)).toBe('open')
  })
  it('effectiveReleaseBranch：空 / 与主工作分支相同视为未设置', () => {
    expect(effectiveReleaseBranch({ mainBranch: 'develop', releaseBranch: 'main' })).toBe('main')
    expect(effectiveReleaseBranch({ mainBranch: 'develop', releaseBranch: ' main ' })).toBe('main')
    expect(effectiveReleaseBranch({ mainBranch: 'develop', releaseBranch: 'develop' })).toBeUndefined()
    expect(effectiveReleaseBranch({ mainBranch: 'develop', releaseBranch: '' })).toBeUndefined()
    expect(effectiveReleaseBranch(undefined)).toBeUndefined()
  })
  it('短 sha 与合并时间', () => {
    expect(shortCommit('0123456789abcdef')).toBe('0123456')
    expect(shortCommit(undefined)).toBe('')
    expect(formatMergedAt('nope')).toBe('')
    expect(formatMergedAt(undefined)).toBe('')
    expect(formatMergedAt(new Date(2026, 1, 3, 4, 5).toISOString())).toBe('02-03 04:05')
  })
})
