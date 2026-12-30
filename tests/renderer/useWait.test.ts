import { describe, expect, it } from 'vitest'
import type { Task } from '@shared/types'
import type { ExclusiveRequest, ResourceSnapshot } from '@shared/resources'
import { waitOfState } from '../../src/renderer/useWait'
import { taskStatusText } from '../../src/renderer/mainView'

const NOW = new Date(2026, 10, 17, 12, 0).getTime()
const task: Task = { id: 'TK-1', title: 't', status: 'todo', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '' }
const state = (t: Task): Parameters<typeof waitOfState>[0] => ({ currentSlug: 'demo', tasks: [t], discussions: [], phases: [], dispatchWaits: {} })
const status = (t: Task, res: ResourceSnapshot | null, now = NOW): string => taskStatusText(t, [t], false, waitOfState(state(t), res, now)(t))

describe('条件变化后，列表和详情用的等待状态跟着变', () => {
  it('独占：待批准 → 已批准 → 拿到', () => {
    const t: Task = { ...task, resources: [{ resource: 'local:compute', mode: 'exclusive' }] }
    const snap = (r: ExclusiveRequest['status'], held = false): ResourceSnapshot => ({
      resources: [],
      states: [{ resource: 'local:compute', phase: held ? 'exclusive' : 'shared', ...(held ? { request: 'XR-1' } : {}) }],
      requests: [{ id: 'XR-1', resource: 'local:compute', project: 'demo', task: 'TK-1', order: 0, batch: 'XR-1', reason: 'r', status: r, requestedAt: '' }],
      history: []
    })
    expect(waitOfState(state(t), snap('pending'), NOW)(t)).toMatchObject({ text: '等你批准独占（XR-1）', needsUser: true })
    expect(waitOfState(state(t), snap('approved'), NOW)(t)).toMatchObject({ needsUser: false })
    expect(status(t, snap('approved'))).toBe('等待中')
    expect(status(t, snap('running', true))).toBe('待派单')
  })

  it('暂停解除，或到了时间', () => {
    const paused: Task = { ...task, pausedReason: 'p', notBefore: new Date(NOW + 3_600_000).toISOString() }
    expect(status(paused, null)).toBe('等待中')
    expect(status({ ...paused, notBefore: undefined }, null)).toBe('待派单')
    expect(status(paused, null, NOW + 3_600_000)).toBe('待派单')
  })
})
