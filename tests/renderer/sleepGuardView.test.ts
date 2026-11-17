import { describe, expect, it } from 'vitest'
import { sleepGuardView } from '../../src/renderer/sleepGuardView'

describe('sleepGuardView（TK-98）', () => {
  it('没有生效 / 没取到：不显示', () => {
    expect(sleepGuardView(null)).toBeUndefined()
    expect(sleepGuardView({ active: false, count: 0, onBattery: false })).toBeUndefined()
  })
  it('生效：☕ + 未完成任务数；接电源时没有合盖提示', () => {
    const v = sleepGuardView({ active: true, count: 4, onBattery: false })
    expect(v?.icon).toBe('☕')
    expect(v?.title).toBe('有 4 个未完成任务，已阻止系统空闲休眠')
  })
  it('使用电池：提示合盖仍会休眠', () => {
    expect(sleepGuardView({ active: true, count: 1, onBattery: true })?.title).toContain('合盖仍会休眠，请接电源并外接显示器，或保持开盖')
  })
})
