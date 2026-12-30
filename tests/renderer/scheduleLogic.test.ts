import { describe, expect, it } from 'vitest'
import { scheduleBadge } from '../../src/renderer/scheduleLogic'

const noon = new Date(2026, 10, 17, 12, 0, 0).getTime()
const night = { window: '18:00-09:00' }

describe('scheduleBadge', () => {
  it('没有每天时段：不显示', () => {
    expect(scheduleBadge({}, noon)).toBeUndefined()
  })
  it('只写时段，要不要等由等待状态说明；时区写进悬停提示', () => {
    expect(scheduleBadge({ schedule: night }, noon)?.text).toBe('⏰ 18:00–09:00')
    expect(scheduleBadge({ schedule: { window: '18:00-09:00', tz: 'Asia/Shanghai' } }, noon)?.title).toContain('Asia/Shanghai')
  })
  it('跳过这一次期间写明什么时候恢复', () => {
    expect(scheduleBadge({ schedule: { ...night, skipUntil: new Date(2026, 10, 17, 18, 0).toISOString() } }, noon)?.title).toContain('本次等待已跳过')
  })
})
