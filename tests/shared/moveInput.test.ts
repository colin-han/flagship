import { describe, expect, it } from 'vitest'
import { MOVE_MAX_AGE_MS, canMoveInput, inputMovedNotice, movedInputs } from '../../src/shared/moveInput'
import type { FlagshipEvent } from '../../src/shared/types'

const T0 = Date.parse('2026-11-18T00:00:00Z')
const ev = (e: Partial<FlagshipEvent> & Pick<FlagshipEvent, 'seq' | 'kind'>): FlagshipEvent => ({ ts: new Date(T0).toISOString(), actor: 'user', text: 'x', ...e })

describe('canMoveInput', () => {
  const input = ev({ seq: 1, kind: 'user_input' })
  it('24 小时内可以，超过不行', () => {
    expect(canMoveInput([input], 1, T0 + MOVE_MAX_AGE_MS).ok).toBe(true)
    expect(canMoveInput([input], 1, T0 + MOVE_MAX_AGE_MS + 1).ok).toBe(false)
  })
  it('已移走 / 移来的 / 非用户输入都不行', () => {
    expect(canMoveInput([input, ev({ seq: 2, kind: 'input_moved', inputSeq: 1 })], 1, T0).ok).toBe(false)
    expect(canMoveInput([ev({ seq: 1, kind: 'user_input', movedFrom: 'a' })], 1, T0).ok).toBe(false)
    expect(canMoveInput([ev({ seq: 1, kind: 'routed' })], 1, T0).ok).toBe(false)
    expect(canMoveInput([], 1, T0).ok).toBe(false)
  })
})

describe('movedInputs / 通知文案', () => {
  it('收集被移走的输入及目标项目名', () => {
    const m = movedInputs([ev({ seq: 2, kind: 'input_moved', inputSeq: 1, movedTo: 'lupin' })])
    expect(m.get(1)).toBe('lupin')
  })
  it('通知文案含编号与目标', () => {
    expect(inputMovedNotice(5, 'lupin')).toBe('[flagship-event] 用户消息 #5 发错了项目，已移到 lupin，请忽略它，已经开始的相关工作请停下并说明')
  })
})
