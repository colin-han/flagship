import { describe, expect, it } from 'vitest'
import { connectedCount, loadingMessage, loadingProgress, loadingView, minShowRemaining, MIN_SHOW_MS, SLOW_AFTER_MS, type LoadingState } from '../../src/shared/loading'

const st = (o: Partial<LoadingState> = {}): LoadingState => ({ stage: 'starting', slug: 'p', projectName: 'Flagship', ...o })

describe('loadingProgress', () => {
  it('阶段推进时单调不减，ready 为 1', () => {
    const stages = ['starting', 'restoring', 'loading-board', 'reconciling-sessions', 'ready'] as const
    const ps = stages.map((stage) => loadingProgress({ stage }))
    expect([...ps].sort((a, b) => a - b)).toEqual(ps)
    expect(ps.at(-1)).toBe(1)
  })
  it('会话连接阶段按 connected/total 插值，越界被截断', () => {
    const at = (connected: number, total: number): number => loadingProgress({ stage: 'reconciling-sessions', connected, total })
    expect(at(0, 6)).toBeCloseTo(0.55)
    expect(at(3, 6)).toBeGreaterThan(at(0, 6))
    expect(at(6, 6)).toBeCloseTo(1)
    expect(at(9, 6)).toBeCloseTo(1)
    expect(at(0, 0)).toBeCloseTo(0.55)
  })
})

describe('loadingMessage / connectedCount', () => {
  it('文案含项目名与连接数', () => {
    expect(loadingMessage(st({ stage: 'restoring' }))).toBe('正在恢复项目 Flagship…')
    expect(loadingMessage(st({ stage: 'reconciling-sessions', connected: 3, total: 6 }))).toBe('正在连接 6 个 agent 会话（3/6）…')
  })
  it('idle / busy / waiting 算已连接', () => {
    expect(connectedCount(['idle', 'busy', 'waiting', 'starting', 'offline', 'failed'])).toBe(3)
  })
})

describe('loadingView', () => {
  const base = { shownAt: 1000, now: 1000, skipped: false }
  it('无状态不显示', () => {
    expect(loadingView({ ...base, state: null }).visible).toBe(false)
  })
  it('加载中显示；就绪但未满最短显示时间仍显示，满后隐藏', () => {
    expect(loadingView({ ...base, state: st({ stage: 'restoring' }) }).visible).toBe(true)
    expect(loadingView({ ...base, now: 1000 + MIN_SHOW_MS - 1, state: st({ stage: 'ready' }) }).visible).toBe(true)
    expect(loadingView({ ...base, now: 1000 + MIN_SHOW_MS, state: st({ stage: 'ready' }) }).visible).toBe(false)
    expect(minShowRemaining(1000, 1100)).toBe(MIN_SHOW_MS - 100)
    expect(minShowRemaining(1000, 5000)).toBe(0)
    expect(minShowRemaining(undefined, 5000)).toBe(0)
  })
  it('超过 15 秒仍未就绪：slow；跳过后隐藏', () => {
    const state = st({ stage: 'reconciling-sessions' })
    expect(loadingView({ ...base, now: 1000 + SLOW_AFTER_MS - 1, state }).slow).toBe(false)
    expect(loadingView({ ...base, now: 1000 + SLOW_AFTER_MS, state }).slow).toBe(true)
    expect(loadingView({ ...base, now: 1000 + SLOW_AFTER_MS, skipped: true, state }).visible).toBe(false)
  })
  it('失败：显示错误，不受跳过和 ready 影响，也不算 slow', () => {
    const v = loadingView({ ...base, now: 1000 + SLOW_AFTER_MS * 2, skipped: true, state: st({ stage: 'loading-board', error: 'boom' }) })
    expect(v).toMatchObject({ visible: true, error: 'boom', slow: false })
  })
})
