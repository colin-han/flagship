import { describe, expect, it } from 'vitest'
import { describeReport, inScope, planRestart, type RestartCandidate } from '../../src/shared/restartPlan'
import { isBusyStatus } from '../../src/shared/sessionState'

const c = (role: string, status: RestartCandidate['status'], promptStale = false): RestartCandidate => ({ role, name: `p-${role}`, status, promptStale })
const all: RestartCandidate[] = [c('triage', 'idle'), c('architect', 'busy'), c('worker-1', 'idle'), c('worker-2', 'waiting'), c('reviewer', 'offline'), c('task-manager', 'idle', true)]

describe('范围与忙闲', () => {
  it('忙碌 = busy / starting / waiting；idle / offline / failed 不算', () => {
    for (const s of ['busy', 'starting', 'waiting'] as const) expect(isBusyStatus(s)).toBe(true)
    for (const s of ['idle', 'offline', 'failed'] as const) expect(isBusyStatus(s)).toBe(false)
  })
  it('inScope：全部 / 分组（infra、worker）/ 提示词落后', () => {
    expect(all.filter((x) => inScope(x, { kind: 'all' }))).toHaveLength(6)
    expect(all.filter((x) => inScope(x, { kind: 'group', group: 'infra' })).map((x) => x.role)).toEqual(['triage', 'reviewer', 'task-manager'])
    expect(all.filter((x) => inScope(x, { kind: 'group', group: 'worker' })).map((x) => x.role)).toEqual(['architect', 'worker-1', 'worker-2'])
    expect(all.filter((x) => inScope(x, { kind: 'stale' })).map((x) => x.role)).toEqual(['task-manager'])
  })
})

describe('planRestart', () => {
  it('全部重启：按原顺序，没有跳过', () => {
    expect(planRestart(all, {})).toEqual({ restart: ['triage', 'architect', 'worker-1', 'worker-2', 'reviewer', 'task-manager'], skippedBusy: [] })
  })
  it('onlyIdle：跳过忙碌的（busy / waiting），空闲和离线的照常重启', () => {
    const p = planRestart(all, { onlyIdle: true })
    expect(p.skippedBusy).toEqual(['architect', 'worker-2'])
    expect(p.restart).toEqual(['triage', 'worker-1', 'reviewer', 'task-manager'])
  })
  it('按分组 / 提示词落后挑选；onlyIdle 同样生效', () => {
    expect(planRestart(all, { scope: { kind: 'group', group: 'worker' }, onlyIdle: true })).toEqual({ restart: ['worker-1'], skippedBusy: ['architect', 'worker-2'] })
    expect(planRestart(all, { scope: { kind: 'stale' } }).restart).toEqual(['task-manager'])
  })
  it('调用者自己排在最后（不论它原来的位置）；调用者不在范围内时不受影响', () => {
    expect(planRestart(all, { callerRole: 'triage' }).restart).toEqual(['architect', 'worker-1', 'worker-2', 'reviewer', 'task-manager', 'triage'])
    expect(planRestart(all, { callerRole: 'task-manager' }).restart.at(-1)).toBe('task-manager')
    expect(planRestart(all, { roles: ['worker-1', 'reviewer'], callerRole: 'triage' }).restart).toEqual(['worker-1', 'reviewer'])
  })
  it('调用者忙碌且 onlyIdle：调用者被跳过（不会在最后重启自己）', () => {
    const p = planRestart([c('triage', 'busy'), c('worker-1', 'idle')], { onlyIdle: true, callerRole: 'triage' })
    expect(p).toEqual({ restart: ['worker-1'], skippedBusy: ['triage'] })
  })
  it('roles 显式指定时只重启这些', () => {
    expect(planRestart(all, { roles: ['worker-1', 'nobody'] }).restart).toEqual(['worker-1'])
  })
})

describe('describeReport', () => {
  it('汇报已重启、推迟的调用者、跳过的忙碌会话与失败', () => {
    expect(describeReport({ restarted: ['a', 'b'], skippedBusy: ['c'], failed: [{ role: 'd', error: 'boom' }], deferred: 'e' })).toBe(
      '已重启 2 个会话：a、b；调用者 e 将在本次返回后重启；跳过忙碌的会话：c；失败：d（boom）'
    )
    expect(describeReport({ restarted: [], skippedBusy: [], failed: [] })).toBe('已重启 0 个会话')
  })
})
