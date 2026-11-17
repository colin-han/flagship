import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Scheduler } from '../../src/shared/types'
import { cronToText, loadSchedulerCollapsed, nextRunText, saveSchedulerCollapsed, splitTaskRefs, visibleSchedulers } from '../../src/renderer/schedulerLogic'
import { detailKindOf, eventRefTarget } from '../../src/renderer/components/labels'

const sc = (id: string, o: Partial<Scheduler> = {}): Scheduler => ({
  id, title: id, enabled: true, createdBy: 'triage', createdAt: '', updatedAt: '', cron: '0 9 * * *', task: { title: 't', priority: 'P2' }, skipIfOpen: true, body: '', ...o
})

describe('cronToText', () => {
  it('常见写法转人话', () => {
    expect(cronToText('0 9 * * *')).toBe('每天 09:00')
    expect(cronToText('30 18 * * 1-5')).toBe('每个工作日 18:30')
    expect(cronToText('0 10 * * 1')).toBe('每周一 10:00')
    expect(cronToText('0 10 * * 1,3')).toBe('每周一、周三 10:00')
    expect(cronToText('0 8 15 * *')).toBe('每月 15 日 08:00')
    expect(cronToText('*/15 * * * *')).toBe('每 15 分钟')
    expect(cronToText('0 */2 * * *')).toBe('每 2 小时')
    expect(cronToText('5 * * * *')).toBe('每小时第 5 分')
  })
  it('转不了显示 cron 原文', () => {
    expect(cronToText('0 9 1 6 *')).toBe('0 9 1 6 *')
    expect(cronToText('0 9-17 * * *')).toBe('0 9-17 * * *')
    expect(cronToText('bad')).toBe('bad')
  })
})

describe('nextRunText / visibleSchedulers', () => {
  const now = new Date(2026, 10, 17, 10, 0)
  it('停用 / 归档 / 无下次 / 有下次', () => {
    expect(nextRunText({ enabled: false, nextRunAt: new Date(2026, 10, 18, 9, 0).toISOString() }, now)).toBe('已停用')
    expect(nextRunText({ enabled: true, archived: true }, now)).toBe('已归档')
    expect(nextRunText({ enabled: true }, now)).toBe('无下次触发')
    expect(nextRunText({ enabled: true, nextRunAt: new Date(2026, 10, 18, 9, 0).toISOString() }, now)).toBe('下次 明天 09:00')
  })
  it('列表不含已归档，按编号排序', () => {
    expect(visibleSchedulers([sc('S-10'), sc('S-2'), sc('S-3', { archived: true })]).map((s) => s.id)).toEqual(['S-2', 'S-10'])
  })
})

describe('折叠记忆', () => {
  beforeEach(() => {
    const m = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) })
  })
  it('默认展开，保存后按项目记住', () => {
    expect(loadSchedulerCollapsed('p')).toBe(false)
    saveSchedulerCollapsed('p', true)
    expect(loadSchedulerCollapsed('p')).toBe(true)
    expect(loadSchedulerCollapsed('q')).toBe(false)
  })
})

describe('运行记录与引用', () => {
  it('任务号拆成可点击片段', () => {
    expect(splitTaskRefs('2026-11-17 09:00 生成 TK-12（P2）')).toEqual([{ text: '2026-11-17 09:00 生成 ' }, { text: 'TK-12', taskId: 'TK-12' }, { text: '（P2）' }])
    expect(splitTaskRefs('无任务')).toEqual([{ text: '无任务' }])
  })
  it('S-n 是计划任务详情引用', () => {
    expect(detailKindOf('S-3')).toBe('scheduler')
    expect(eventRefTarget('S-3', [])).toBe('S-3')
  })
})
