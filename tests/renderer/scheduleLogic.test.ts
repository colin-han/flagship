import { describe, expect, it } from 'vitest'
import { scheduleBadge } from '../../src/renderer/scheduleLogic'

const noon = new Date(2026, 10, 17, 12, 0, 0).getTime()
const evening = new Date(2026, 10, 17, 19, 0, 0).getTime()
const night = { window: '18:00-09:00' }

describe('scheduleBadge', () => {
  it('没有执行时段：不显示', () => {
    expect(scheduleBadge({ status: 'todo' }, noon)).toBeUndefined()
  })
  it('todo 且在窗口外：标"等待执行时段"（灰色）；窗口内只显示 ⏰ 窗口', () => {
    const waiting = scheduleBadge({ status: 'todo', schedule: night }, noon)
    expect(waiting).toMatchObject({ text: '⏰ 18:00–09:00 · 等待执行时段', waiting: true })
    expect(waiting?.title).toContain('当前在窗口外')
    expect(scheduleBadge({ status: 'todo', schedule: night }, evening)).toMatchObject({ text: '⏰ 18:00–09:00', waiting: false })
  })
  it('进行中的任务不显示"等待"（窗口外只会收到暂停通知）；时区写进悬停提示', () => {
    expect(scheduleBadge({ status: 'in_progress', schedule: night }, noon)).toMatchObject({ text: '⏰ 18:00–09:00', waiting: false })
    expect(scheduleBadge({ status: 'todo', schedule: { window: '18:00-09:00', tz: 'Asia/Shanghai' } }, evening)?.title).toContain('Asia/Shanghai')
  })
})
