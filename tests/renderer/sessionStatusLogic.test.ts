import { describe, expect, it } from 'vitest'
import type { SessionRuntime } from '../../src/shared/types'
import { dotStatus, isErrorState, staleHint, stuckLabel } from '../../src/renderer/sessionStatusLogic'

const s = (over: Partial<SessionRuntime> = {}): SessionRuntime => ({ name: 'p-w', role: 'w', model: 'm', cwd: '', status: 'idle', ...over })

describe('状态显示优先级：错误 > 忙闲 > 待空闲后自动重启', () => {
  it('错误状态：failed / 疑似卡住 / 需要登录', () => {
    expect(isErrorState(s({ status: 'failed' }))).toBe(true)
    expect(isErrorState(s({ status: 'busy', stuckMinutes: 12 }))).toBe(true)
    expect(isErrorState(s({ authRequired: true }))).toBe(true)
    expect(isErrorState(s({ status: 'busy' }))).toBe(false)
    expect(isErrorState(s({ promptStale: true }))).toBe(false)
  })

  it('状态点：疑似卡住 / 需要登录显示红点（failed 样式），否则按忙闲', () => {
    expect(dotStatus(s({ status: 'busy', stuckMinutes: 12 }))).toBe('failed')
    expect(dotStatus(s({ status: 'idle', authRequired: true }))).toBe('failed')
    expect(dotStatus(s({ status: 'busy' }))).toBe('busy')
    expect(dotStatus(s({ status: 'offline' }))).toBe('offline')
  })

  it('疑似卡住的文案', () => {
    expect(stuckLabel(15)).toBe('疑似卡住（15 分钟无输出）')
  })

  it('提示词落后：开启自动重启显示淡色"待空闲后自动重启"；关闭时保留"需重启"与手动入口', () => {
    expect(staleHint(s({ promptStale: true }), true)).toMatchObject({ kind: 'auto', label: '待空闲后自动重启' })
    expect(staleHint(s({ promptStale: true }), false)).toMatchObject({ kind: 'manual', label: '需重启' })
    expect(staleHint(s({ promptStale: true, status: 'busy' }), true)?.kind).toBe('auto')
  })

  it('错误状态下不显示任何"需重启"类提示；没有落后时没有提示', () => {
    for (const autoRestart of [true, false]) {
      expect(staleHint(s({ promptStale: true, stuckMinutes: 10, status: 'busy' }), autoRestart)).toBeUndefined()
      expect(staleHint(s({ promptStale: true, authRequired: true }), autoRestart)).toBeUndefined()
      expect(staleHint(s({ promptStale: true, status: 'failed' }), autoRestart)).toBeUndefined()
      expect(staleHint(s(), autoRestart)).toBeUndefined()
    }
  })
})
