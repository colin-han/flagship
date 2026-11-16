import { describe, expect, it } from 'vitest'
import { withSessionHistory, type SessionRecord } from '../../../src/main/session/sessionManager'

const rec = (sessionId?: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({ cwd: '/w', token: 't', ...(sessionId ? { sessionId } : {}), ...extra })

describe('withSessionHistory（TK-72）', () => {
  it('首次出现 sessionId：开一条历史（from）', () => {
    const r = withSessionHistory(undefined, rec('s1'), '2026-11-13T00:00:00Z')
    expect(r.history).toEqual([{ sessionId: 's1', from: '2026-11-13T00:00:00Z' }])
  })

  it('sessionId 变化：关闭旧条目（to）并为新的开一条；旧记录里没有历史时补上旧 sessionId', () => {
    const r1 = withSessionHistory(undefined, rec('s1'), '2026-11-13T00:00:00Z')
    const r2 = withSessionHistory(r1, rec('s2', { token: r1.token }), '2026-11-13T05:00:00Z')
    expect(r2.history).toEqual([
      { sessionId: 's1', from: '2026-11-13T00:00:00Z', to: '2026-11-13T05:00:00Z' },
      { sessionId: 's2', from: '2026-11-13T05:00:00Z' }
    ])
    const legacy = withSessionHistory(rec('old'), rec('new'), '2026-11-14T00:00:00Z')
    expect(legacy.history).toEqual([{ sessionId: 'old', to: '2026-11-14T00:00:00Z' }, { sessionId: 'new', from: '2026-11-14T00:00:00Z' }])
  })

  it('sessionId 不变：历史不变；没有 sessionId 时不写历史', () => {
    const r1 = withSessionHistory(undefined, rec('s1'), '2026-11-13T00:00:00Z')
    expect(withSessionHistory(r1, { ...r1, promptVersion: 'v' }, '2026-11-13T09:00:00Z').history).toEqual(r1.history)
    expect(withSessionHistory(undefined, rec(), '2026-11-13T00:00:00Z').history).toBeUndefined()
  })
})
