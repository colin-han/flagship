import { describe, expect, it } from 'vitest'
import { formatWindow, inWindow, minuteOfDay, normalizeSchedule, parseWindow } from '../../src/shared/schedule'

/** 本机时区的某一天某时刻（测试不依赖运行机器的时区） */
const local = (h: number, m = 0): number => new Date(2026, 10, 17, h, m, 0).getTime()

describe('parseWindow / normalizeSchedule', () => {
  it('解析 HH:MM-HH:MM；起止相同、越界、格式错误返回 undefined', () => {
    expect(parseWindow('18:00-09:00')).toEqual({ startMin: 1080, endMin: 540 })
    expect(parseWindow('9:05-17:30')).toEqual({ startMin: 545, endMin: 1050 })
    for (const bad of ['18:00', '18:00-18:00', '24:00-09:00', '18:60-09:00', 'abc', '']) expect(parseWindow(bad)).toBeUndefined()
  })
  it('规范化：补零；非法窗口、未知时区抛出清楚的错误', () => {
    expect(normalizeSchedule({ window: '9:05-17:30' })).toEqual({ window: '09:05-17:30' })
    expect(normalizeSchedule({ window: '18:00-09:00', tz: ' Asia/Shanghai ' })).toEqual({ window: '18:00-09:00', tz: 'Asia/Shanghai' })
    expect(() => normalizeSchedule({ window: '18:00-18:00' })).toThrow('HH:MM-HH:MM')
    expect(() => normalizeSchedule({ window: '18:00-09:00', tz: 'Mars/Base' })).toThrow('未知的时区')
  })
  it('展示用 en dash', () => {
    expect(formatWindow({ window: '18:00-09:00' })).toBe('18:00–09:00')
  })
})

describe('inWindow', () => {
  const night = { window: '18:00-09:00' }
  it('跨午夜窗口：18:00 起（含）到次日 09:00（不含）', () => {
    expect(inWindow(night, local(17, 59))).toBe(false)
    expect(inWindow(night, local(18, 0))).toBe(true)
    expect(inWindow(night, local(23, 30))).toBe(true)
    expect(inWindow(night, local(0, 0))).toBe(true)
    expect(inWindow(night, local(8, 59))).toBe(true)
    expect(inWindow(night, local(9, 0))).toBe(false)
    expect(inWindow(night, local(12, 0))).toBe(false)
  })
  it('不跨午夜窗口', () => {
    const day = { window: '09:00-17:00' }
    expect(inWindow(day, local(8, 59))).toBe(false)
    expect(inWindow(day, local(9, 0))).toBe(true)
    expect(inWindow(day, local(16, 59))).toBe(true)
    expect(inWindow(day, local(17, 0))).toBe(false)
  })
  it('没有执行时段 / 窗口不合法：视为一直在窗口内（任务不会因此永远派不出去）', () => {
    expect(inWindow(undefined, local(12))).toBe(true)
    expect(inWindow({ window: 'garbage' }, local(12))).toBe(true)
  })
  it('指定时区：按该时区的钟点判定', () => {
    const t = Date.UTC(2026, 10, 17, 11, 0) // UTC 11:00 = 上海 19:00
    expect(minuteOfDay(t, 'UTC')).toBe(660)
    expect(minuteOfDay(t, 'Asia/Shanghai')).toBe(19 * 60)
    expect(inWindow({ window: '18:00-09:00', tz: 'Asia/Shanghai' }, t)).toBe(true)
    expect(inWindow({ window: '18:00-09:00', tz: 'UTC' }, t)).toBe(false)
  })
})
