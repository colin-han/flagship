import { describe, expect, it } from 'vitest'
import { formatWindow, inWindow, minuteOfDay, nextWindowStart, normalizeSchedule, parseWindow } from '../../src/shared/schedule'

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

describe('只跳过本次等待（TK-613）', () => {
  const night = { window: '18:00-09:00' }

  it('跳过期间视为在时段内；到下一个窗口开始后照常，窗口结束即在时段外', () => {
    const until = new Date(nextWindowStart(night, local(12)) as number).toISOString()
    expect(until).toBe(new Date(local(18)).toISOString())
    const s = { ...night, skipUntil: until }
    expect(inWindow(s, local(12))).toBe(true)
    expect(inWindow(s, local(20))).toBe(true)
    expect(inWindow(s, local(9) + 86_400_000)).toBe(false)
    expect(inWindow(s, local(12) + 86_400_000)).toBe(false)
  })

  it('跨午夜窗口、当天窗口已过：下一个开始在今天或次日', () => {
    expect(nextWindowStart({ window: '23:00-01:00' }, local(3, 30))).toBe(local(23))
    expect(nextWindowStart({ window: '10:00-11:00' }, local(12, 0) + 30_000)).toBe(local(10) + 86_400_000)
  })

  it('按任务时区计算', () => {
    const now = Date.parse('2026-11-17T12:00:00Z') // 上海 20:00
    expect(new Date(nextWindowStart({ window: '09:00-10:00', tz: 'Asia/Shanghai' }, now) as number).toISOString()).toBe('2026-11-18T01:00:00.000Z')
    // 纽约 2026-11-01 结束夏令时：前一天中午起，下一个 09:00 已是冬令时
    expect(new Date(nextWindowStart({ window: '09:00-10:00', tz: 'America/New_York' }, Date.parse('2026-10-31T16:00:00Z')) as number).toISOString()).toBe('2026-11-01T14:00:00.000Z')
  })

  it('没有 skipUntil 的旧数据不变；重新设置时段（规范化）去掉跳过标记', () => {
    expect(inWindow(night, local(12))).toBe(false)
    expect(normalizeSchedule({ ...night, skipUntil: new Date(local(18)).toISOString() })).toEqual(night)
  })
})
