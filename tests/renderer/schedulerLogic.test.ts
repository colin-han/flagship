import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Scheduler } from '../../src/shared/types'
import { lastRunSummary, parseRunLog, parseRunLine, relativeToNow, RUN_LOG_VISIBLE, schedulerBadge, cronFormatProblem, cronToText, loadSchedulerCollapsed, nextRunText, saveSchedulerCollapsed, visibleSchedulers } from '../../src/renderer/schedulerLogic'
import { detailKindOf, eventRefTarget } from '../../src/renderer/components/labels'

const sc = (id: string, o: Partial<Scheduler> = {}): Scheduler => ({
  id, name: `s-${id.slice(2)}`, title: id, enabled: true, createdBy: 'triage', createdAt: '', updatedAt: '', cron: '0 9 * * *', task: { title: 't', priority: 'P2' }, skipIfOpen: true, body: '', ...o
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
  it('S-n 是计划任务详情引用', () => {
    expect(detailKindOf('S-3')).toBe('scheduler')
    expect(eventRefTarget('S-3', [])).toBe('S-3')
  })
})

describe('运行记录解析（TK-119）', () => {
  it('生成 / 跳过 / 补跑 / 手动运行', () => {
    expect(parseRunLine('- 2026-11-17 09:00 · 触发：生成 TK-12')).toEqual({ raw: '2026-11-17 09:00 · 触发：生成 TK-12', at: '2026-11-17 09:00', kind: 'trigger', result: 'created', taskId: 'TK-12' })
    expect(parseRunLine('- 2026-11-17 09:00 · 触发：跳过（上次生成的 TK-12 尚未结束）')).toMatchObject({ kind: 'trigger', result: 'skipped', reason: '上次生成的 TK-12 尚未结束' })
    expect(parseRunLine('- 2026-11-17 10:30 · 补跑：生成 TK-13')).toMatchObject({ kind: 'catchup', result: 'created', taskId: 'TK-13' })
    expect(parseRunLine('- 2026-11-17 11:00 · 手动运行（user）：生成 TK-14')).toMatchObject({ kind: 'manual', actor: 'user', taskId: 'TK-14' })
  })
  it('无法识别的行只保留原文', () => {
    expect(parseRunLine('- 随便写的一行')).toEqual({ raw: '随便写的一行' })
  })
  it('按时间倒序（文件里最新在最后），忽略空行', () => {
    const es = parseRunLog('- 2026-11-16 09:00 · 触发：生成 TK-1\n\n- 2026-11-17 09:00 · 触发：生成 TK-2\n')
    expect(es.map((e) => e.taskId)).toEqual(['TK-2', 'TK-1'])
    expect(parseRunLog('')).toEqual([])
    expect(RUN_LOG_VISIBLE).toBe(10)
  })
})

describe('摘要卡显示（TK-119）', () => {
  it('状态徽标', () => {
    expect(schedulerBadge({ enabled: true })).toEqual({ state: 'enabled', text: '已启用' })
    expect(schedulerBadge({ enabled: false })).toEqual({ state: 'disabled', text: '已停用' })
    expect(schedulerBadge({ enabled: true, archived: true })).toEqual({ state: 'archived', text: '已归档' })
  })
  it('相对时间：未来 / 过去 / 边界', () => {
    const now = new Date(2026, 10, 17, 12, 0)
    expect(relativeToNow(new Date(2026, 10, 17, 15, 0).toISOString(), now)).toBe('3 小时后')
    expect(relativeToNow(new Date(2026, 10, 17, 11, 30).toISOString(), now)).toBe('30 分钟前')
    expect(relativeToNow(new Date(2026, 10, 19, 12, 0).toISOString(), now)).toBe('2 天后')
    expect(relativeToNow(now.toISOString(), now)).toBe('即将')
    expect(relativeToNow(undefined, now)).toBe('')
  })
  it('上次触发：优先取运行记录最新一条，没有则退回 lastRunAt', () => {
    const es = parseRunLog('- 2026-11-16 09:00 · 触发：生成 TK-1\n- 2026-11-17 09:00 · 触发：跳过（还没结束）')
    expect(lastRunSummary({}, es)).toEqual({ when: '2026-11-17 09:00', skipped: '还没结束' })
    expect(lastRunSummary({ lastRunAt: '2026-11-15T01:00:00.000Z', lastTaskId: 'TK-9' }, [])).toEqual({ when: '2026-11-15T01:00:00.000Z', taskId: 'TK-9' })
    expect(lastRunSummary({}, [])).toBeUndefined()
  })
})

describe('触发规则的 cron 预校验（TK-282，D-52 q3）', () => {
  it('5 段通过；段数不对 / 空段给出提示；完整校验交给后端', () => {
    expect(cronFormatProblem('0 9 * * 1-5')).toBeUndefined()
    expect(cronFormatProblem('*/10 * * * *')).toBeUndefined()
    expect(cronFormatProblem('0 9 * *')).toContain('5 段')
    expect(cronFormatProblem('0 9 * * * *')).toContain('5 段')
    expect(cronFormatProblem('0 9  * *')).toContain('5 段')
    expect(cronFormatProblem('  0 9 * * *  '.trim())).toBeUndefined()
  })
})
