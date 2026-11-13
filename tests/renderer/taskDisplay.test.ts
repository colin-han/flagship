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
